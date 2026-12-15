// Experimental M1 Day 4: 120 Hz native UIKit page-turn overlay for iPhone reader.
//
// Strictly gated:
// - Default OFF; stays completely inert (`panRecognizer.isEnabled = false`,
//   `pageTurnHostView.isHidden = true`, zero snapshots) until opted in.
// - iPhone only (`UIDevice.current.userInterfaceIdiom == .phone`).
// - Reader route only (`coordinator.isReaderMode == true`), torn down immediately
//   when leaving `/reader/*`.
// - Zero glass / zero blur / zero new visual elements: plain `UIView` /
//   `UIImageView` snapshots + critically-damped `UIViewPropertyAnimator` spring
//   matching the existing `cover` / `slide` / `light` page-turn visuals.
// - Uses `WKWebView.resizableSnapshotView(from:afterScreenUpdates:false)` for
//   instant frame-0 freezing and asynchronous `WKWebView.takeSnapshot(with:)`
//   for background adjacent-page caching (conceptual snapshot-caching idea only;
//   clean-room UIKit implementation).

import QuartzCore
import UIKit
import WebKit

/// Weak trampoline so `WKUserContentController` never retains `PageTurnOverlay`.
private final class WeakPageTurnScriptHandler: NSObject, WKScriptMessageHandler {
  weak var target: PageTurnOverlay?

  init(target: PageTurnOverlay) {
    self.target = target
  }

  func userContentController(
    _ userContentController: WKUserContentController,
    didReceive message: WKScriptMessage
  ) {
    Task { @MainActor in
      self.target?.handleScriptMessage(message.body)
    }
  }
}

/// Passive single-finger pan recognizer mirroring `DrawerGestureBridge` so
/// taps, double-taps, long-press selection, and pinch-zoom pass straight to
/// `WKWebView` untouched.
private final class PassivePageTurnPanRecognizer: UIPanGestureRecognizer {
  override init(target: Any?, action: Selector?) {
    super.init(target: target, action: action)
    cancelsTouchesInView = false
    delaysTouchesBegan = false
    delaysTouchesEnded = false
    maximumNumberOfTouches = 1
  }
}

/// Plain linear gradient shadow strip (`CAGradientLayer`, zero blur/glass)
/// matching `paginator.js`'s `#cover-shadow` and `#seam-shadow`.
private final class PlainGradientStripView: UIView {
  override class var layerClass: AnyClass { CAGradientLayer.self }

  var gradientLayer: CAGradientLayer {
    layer as! CAGradientLayer
  }

  init(colors: [CGColor], locations: [NSNumber]) {
    super.init(frame: .zero)
    isUserInteractionEnabled = false
    backgroundColor = .clear
    gradientLayer.startPoint = CGPoint(x: 0, y: 0.5)
    gradientLayer.endPoint = CGPoint(x: 1, y: 0.5)
    gradientLayer.colors = colors
    gradientLayer.locations = locations
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }
}

private enum OverlayTurnStyle: String {
  case cover
  case slide
  case light

  var commitThreshold: CGFloat {
    switch self {
    case .cover: return 0.32
    case .slide: return 0.35
    case .light: return 0.22
    }
  }

  /// Flick threshold in pt/s (matches paginator.js 0.35 / 0.25 px/ms).
  var flickVelocityPtPerSec: CGFloat {
    switch self {
    case .cover, .slide: return 350.0
    case .light: return 250.0
    }
  }

  var baseSettleDuration: TimeInterval {
    switch self {
    case .cover: return 0.28
    case .slide: return 0.29
    case .light: return 0.18
    }
  }
}

private struct ArmedTouchContext {
  let token: Int
  let armedAt: CFTimeInterval
  let canPrev: Bool
  let canNext: Bool
  let prevIsCrossChapter: Bool
  let nextIsCrossChapter: Bool
  let turnStyle: OverlayTurnStyle
  let pageKey: String
  let prevKey: String
  let nextKey: String
  let pageRect: CGRect
  let bgColor: UIColor
  let isDark: Bool
}

private final class ActiveOverlaySession {
  let token: Int
  var direction: Int  // +1 forward (next), -1 backward (prev)
  let canPrev: Bool
  let canNext: Bool
  let prevIsCrossChapter: Bool
  let nextIsCrossChapter: Bool
  let turnStyle: OverlayTurnStyle
  let pageKey: String
  let prevKey: String
  let nextKey: String
  let pageRect: CGRect
  let bgColor: UIColor
  let isDark: Bool
  let isProgrammatic: Bool

  var anchorX: CGFloat
  var currentDx: CGFloat = 0
  var isSettling: Bool = false
  var committed: Bool = false
  var springFinished: Bool = false
  var jsSettled: Bool = false
  var preparedDirections: Set<Int> = []
  var hasAdjacentImage: Bool = false

  init(
    armed: ArmedTouchContext,
    direction: Int,
    anchorX: CGFloat,
    isProgrammatic: Bool
  ) {
    self.token = armed.token
    self.direction = direction
    self.canPrev = armed.canPrev
    self.canNext = armed.canNext
    self.prevIsCrossChapter = armed.prevIsCrossChapter
    self.nextIsCrossChapter = armed.nextIsCrossChapter
    self.turnStyle = armed.turnStyle
    self.pageKey = armed.pageKey
    self.prevKey = armed.prevKey
    self.nextKey = armed.nextKey
    self.pageRect = armed.pageRect
    self.bgColor = armed.bgColor
    self.isDark = armed.isDark
    self.anchorX = anchorX
    self.isProgrammatic = isProgrammatic
  }

  func targetKey(for dir: Int) -> String {
    dir > 0 ? nextKey : prevKey
  }

  func isCrossChapter(for dir: Int) -> Bool {
    dir > 0 ? nextIsCrossChapter : prevIsCrossChapter
  }
}

@MainActor
@objc(PageTurnOverlay)
public final class PageTurnOverlay: NSObject, ChromeOverlayModule, UIGestureRecognizerDelegate {
  public static let messageHandlerName = "lanternPageTurn"

  private static let dragSlopPt: CGFloat = 8.0
  private static let horizontalDominanceRatio: CGFloat = 1.15
  private static let maxCachedSnapshots: Int = 6
  private static let armedGestureTTL: CFTimeInterval = 0.75
  private static let settleFallbackSec: TimeInterval = 0.90
  private static let idleCaptureDelaySec: TimeInterval = 0.18
  private static let coverUnderShiftRatio: CGFloat = 0.05
  private static let coverMaxDimOpacity: CGFloat = 0.08
  private static let coverShadowWidthPt: CGFloat = 28.0
  private static let seamShadowWidthPt: CGFloat = 14.0

  public nonisolated var moduleName: String { "PageTurnOverlay" }

  private weak var coordinator: NativeChromeCoordinator?
  private weak var webview: WKWebView?

  private let isPhone: Bool = UIDevice.current.userInterfaceIdiom == .phone
  private var isMessageHandlerInstalled = false
  private var isConfigEnabled = false
  private var isSelectionActive = false
  private var currentPageKey: String = ""
  private var currentPageRect: CGRect = .zero
  private var currentBgColor: UIColor = .systemBackground
  private var currentIsDark: Bool = false

  // Plain UIKit overlay host placed directly above `WKWebView` (never inside
  // `overlayView` or `tabHostView`, keeping N1's reader zero-glass invariant intact).
  private let pageTurnHostView = UIView()
  private let underContainer = UIView()
  private let dimView = UIView()
  private let topContainer = UIView()
  private let currentSnapshotHost = UIView()
  private let adjacentImageView = UIImageView()
  private var currentSnapshotView: UIView?

  private let coverShadowView = PlainGradientStripView(
    colors: [
      UIColor(red: 46.0 / 255.0, green: 34.0 / 255.0, blue: 22.0 / 255.0, alpha: 0.22).cgColor,
      UIColor(red: 46.0 / 255.0, green: 34.0 / 255.0, blue: 22.0 / 255.0, alpha: 0.08).cgColor,
      UIColor.clear.cgColor,
    ],
    locations: [0.0, 0.42, 1.0]
  )
  private let seamShadowView = PlainGradientStripView(
    colors: [
      UIColor.black.withAlphaComponent(0.14).cgColor,
      UIColor.clear.cgColor,
    ],
    locations: [0.0, 1.0]
  )

  private var panRecognizer: PassivePageTurnPanRecognizer?
  private var armedTouch: ArmedTouchContext?
  private var panStartLocation: CGPoint?
  private var panRejectedForCurrentTouch = false
  private var activeSession: ActiveOverlaySession?
  private var activeAnimator: UIViewPropertyAnimator?
  private var settleFallbackWorkItem: DispatchWorkItem?
  private var programmaticPrepareFallbackWorkItem: DispatchWorkItem?
  private var idleCaptureWorkItem: DispatchWorkItem?

  // Bounded LRU cache of page snapshots (cleared on resize, style change,
  // memory warning, or leaving reader mode).
  private var snapshotCache: [String: UIImage] = [:]
  private var snapshotOrder: [String] = []
  private var inFlightCaptureKey: String?

  // Diagnostic counters surfaced only on explicit `inspect` message.
  private var sessionsStarted: Int = 0
  private var sessionsCommitted: Int = 0
  private var sessionsCancelled: Int = 0
  private var cacheHits: Int = 0
  private var cacheMisses: Int = 0

  public required override init() {
    super.init()
  }

  deinit {
    NotificationCenter.default.removeObserver(self)
  }

  // MARK: - ChromeOverlayModule

  public func attach(to coordinator: NativeChromeCoordinator) {
    self.coordinator = coordinator
    guard let webview = coordinator.webview else { return }
    self.webview = webview

    // Install script message handler even on non-phone so JS can query safely
    // without unhandled handler errors; gesture recognizer & host view are
    // strictly iPhone-only.
    let handler = WeakPageTurnScriptHandler(target: self)
    webview.configuration.userContentController.removeScriptMessageHandler(
      forName: Self.messageHandlerName
    )
    webview.configuration.userContentController.add(handler, name: Self.messageHandlerName)
    isMessageHandlerInstalled = true

    guard isPhone else { return }

    configureOverlayViews()
    if let container = webview.superview {
      pageTurnHostView.frame = container.bounds
      container.insertSubview(pageTurnHostView, aboveSubview: webview)
    }

    let pan = PassivePageTurnPanRecognizer(target: self, action: #selector(handlePan(_:)))
    pan.delegate = self
    pan.isEnabled = false
    webview.addGestureRecognizer(pan)
    panRecognizer = pan

    NotificationCenter.default.addObserver(
      self,
      selector: #selector(handleReduceMotionDidChange),
      name: UIAccessibility.reduceMotionStatusDidChangeNotification,
      object: nil
    )
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(handleMemoryWarning),
      name: UIApplication.didReceiveMemoryWarningNotification,
      object: nil
    )

    updateRecognizerEnabledState()
  }

  public func chromeModeDidChange(_ mode: String, animated: Bool) {
    if mode != "reader" {
      teardownActiveSession(notifyJS: false)
      clearSnapshotCache()
      armedTouch = nil
      isSelectionActive = false
    }
    updateRecognizerEnabledState()
  }

  public func sizeClassDidChange(_ sizeClass: String) {
    teardownActiveSession(notifyJS: true)
    clearSnapshotCache()
  }

  private func configureOverlayViews() {
    pageTurnHostView.isHidden = true
    pageTurnHostView.isUserInteractionEnabled = false
    pageTurnHostView.clipsToBounds = true
    pageTurnHostView.backgroundColor = .clear

    underContainer.isUserInteractionEnabled = false
    underContainer.backgroundColor = .clear
    underContainer.clipsToBounds = true

    dimView.isUserInteractionEnabled = false
    dimView.backgroundColor = .black
    dimView.alpha = 0

    topContainer.isUserInteractionEnabled = false
    topContainer.backgroundColor = .clear
    topContainer.clipsToBounds = true

    currentSnapshotHost.isUserInteractionEnabled = false
    currentSnapshotHost.backgroundColor = .clear
    currentSnapshotHost.clipsToBounds = true

    adjacentImageView.isUserInteractionEnabled = false
    adjacentImageView.contentMode = .scaleToFill
    adjacentImageView.clipsToBounds = true
    adjacentImageView.backgroundColor = .clear

    coverShadowView.isHidden = true
    seamShadowView.isHidden = true

    pageTurnHostView.addSubview(underContainer)
    pageTurnHostView.addSubview(dimView)
    pageTurnHostView.addSubview(topContainer)
    pageTurnHostView.addSubview(coverShadowView)
    pageTurnHostView.addSubview(seamShadowView)
  }

  private func updateRecognizerEnabledState() {
    let canRun = isPhone
      && (coordinator?.isReaderMode == true)
      && isConfigEnabled
      && !UIAccessibility.isReduceMotionEnabled
      && !isSelectionActive
    panRecognizer?.isEnabled = canRun
    if !canRun && activeSession == nil {
      pageTurnHostView.isHidden = true
    }
  }

  @objc private func handleReduceMotionDidChange() {
    if UIAccessibility.isReduceMotionEnabled {
      teardownActiveSession(notifyJS: true)
    }
    updateRecognizerEnabledState()
  }

  @objc private func handleMemoryWarning() {
    clearSnapshotCache()
  }

  // MARK: - UIGestureRecognizerDelegate

  nonisolated public func gestureRecognizer(
    _ gestureRecognizer: UIGestureRecognizer,
    shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
  ) -> Bool {
    return true
  }

  public func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
    guard isPhone,
      coordinator?.isReaderMode == true,
      isConfigEnabled,
      !UIAccessibility.isReduceMotionEnabled,
      !isSelectionActive,
      let pan = gestureRecognizer as? UIPanGestureRecognizer,
      let webview = webview
    else {
      return false
    }

    // Require an active touch-arm inside the reader content rect; touches on
    // bottom sheets, word cards, toolbars, or scrubbers never arm paginator.
    guard let armed = armedTouch,
      CACurrentMediaTime() - armed.armedAt <= Self.armedGestureTTL
    else {
      return false
    }

    let loc = pan.location(in: webview)
    guard armed.pageRect.width > 1, armed.pageRect.height > 1, armed.pageRect.contains(loc) else {
      return false
    }

    let vel = pan.velocity(in: webview)
    if abs(vel.y) > abs(vel.x) * 1.15 && abs(vel.y) > 20 {
      return false
    }
    return true
  }

  // MARK: - 120 Hz UIKit Pan Handling

  @objc private func handlePan(_ recognizer: UIPanGestureRecognizer) {
    guard isPhone, let webview = webview else { return }
    let location = recognizer.location(in: webview)

    switch recognizer.state {
    case .began:
      panRejectedForCurrentTouch = false
      panStartLocation = location
      if let existing = activeSession {
        if existing.isSettling && (!existing.committed || existing.jsSettled) {
          finishActiveSessionImmediately()
        } else {
          // Cross-chapter commit still loading in WebView: do not race.
          panRejectedForCurrentTouch = true
          return
        }
      }

    case .changed:
      if panRejectedForCurrentTouch { return }

      if activeSession == nil {
        guard let armed = armedTouch,
          CACurrentMediaTime() - armed.armedAt <= Self.armedGestureTTL,
          !isSelectionActive
        else {
          panRejectedForCurrentTouch = true
          return
        }
        let start = panStartLocation ?? location
        let dx = location.x - start.x
        let dy = location.y - start.y
        let absDx = abs(dx)
        let absDy = abs(dy)

        if absDx < Self.dragSlopPt && absDy < Self.dragSlopPt {
          return
        }
        if absDy >= Self.dragSlopPt && absDx <= absDy * Self.horizontalDominanceRatio {
          panRejectedForCurrentTouch = true
          return
        }
        if absDx >= Self.dragSlopPt && absDx > absDy * Self.horizontalDominanceRatio {
          let dir = dx < 0 ? 1 : -1
          if (dir > 0 && !armed.canNext) || (dir < 0 && !armed.canPrev) {
            return
          }
          beginDragSession(armed: armed, direction: dir, anchorX: location.x)
        }
        return
      }

      guard let session = activeSession, !session.isSettling else { return }
      let width = max(1.0, session.pageRect.width)
      let minDx: CGFloat = session.canNext ? -width : 0
      let maxDx: CGFloat = session.canPrev ? width : 0
      let clampedDx = max(minDx, min(maxDx, location.x - session.anchorX))

      if clampedDx != 0 {
        let desiredDir = clampedDx < 0 ? 1 : -1
        if desiredDir != session.direction {
          switchSessionDirection(session: session, to: desiredDir)
        }
      }

      session.currentDx = clampedDx
      applyDragFrame(session: session, dx: clampedDx)

    case .ended:
      defer {
        panStartLocation = nil
        panRejectedForCurrentTouch = false
        armedTouch = nil
      }
      guard let session = activeSession, !session.isSettling else { return }
      let velocityX = recognizer.velocity(in: webview).x
      let commit = Self.shouldCommitTurn(
        dx: session.currentDx,
        width: session.pageRect.width,
        velocityX: velocityX,
        direction: session.direction,
        canPrev: session.canPrev,
        canNext: session.canNext,
        style: session.turnStyle
      )
      settleSession(session: session, commit: commit, velocityX: velocityX)

    case .cancelled, .failed:
      panStartLocation = nil
      panRejectedForCurrentTouch = false
      armedTouch = nil
      if let session = activeSession, !session.isSettling {
        settleSession(session: session, commit: false, velocityX: 0)
      }

    default:
      break
    }
  }

  // MARK: - Overlay Session Lifecycle

  private func beginDragSession(armed: ArmedTouchContext, direction: Int, anchorX: CGFloat) {
    guard let webview = webview else { return }
    cancelIdleCapture()

    guard let snapshot = webview.resizableSnapshotView(
      from: armed.pageRect,
      afterScreenUpdates: false,
      withCapInsets: .zero
    ) else {
      return
    }

    let session = ActiveOverlaySession(
      armed: armed,
      direction: direction,
      anchorX: anchorX,
      isProgrammatic: false
    )
    activeSession = session
    sessionsStarted += 1

    mountSessionViews(session: session, currentSnapshot: snapshot)
    prepareAdjacentPageIfNeeded(session: session, direction: direction)
    applyDragFrame(session: session, dx: 0)
  }

  private func startProgrammaticTurn(armed: ArmedTouchContext, direction: Int) {
    guard isPhone,
      coordinator?.isReaderMode == true,
      isConfigEnabled,
      !UIAccessibility.isReduceMotionEnabled,
      let webview = webview
    else {
      notifyJSProgrammaticFallback(token: armed.token, dir: direction)
      return
    }

    if activeSession != nil {
      finishActiveSessionImmediately()
    }
    cancelIdleCapture()

    guard let snapshot = webview.resizableSnapshotView(
      from: armed.pageRect,
      afterScreenUpdates: false,
      withCapInsets: .zero
    ) else {
      notifyJSProgrammaticFallback(token: armed.token, dir: direction)
      return
    }

    let session = ActiveOverlaySession(
      armed: armed,
      direction: direction,
      anchorX: 0,
      isProgrammatic: true
    )
    activeSession = session
    sessionsStarted += 1

    mountSessionViews(session: session, currentSnapshot: snapshot)
    applyDragFrame(session: session, dx: 0)
    if session.turnStyle == .cover {
      coverShadowView.alpha = 0.85
    } else if session.turnStyle == .slide {
      seamShadowView.alpha = 0.45
    }

    let canAnimateImmediately =
      session.hasAdjacentImage
      || session.isCrossChapter(for: direction)
      || (session.turnStyle == .cover && direction > 0)

    if canAnimateImmediately {
      // Immediately settle with 120 Hz spring while JS commits the target page
      // underneath the frozen snapshot.
      settleSession(session: session, commit: true, velocityX: 0)
    } else {
      // Cache miss on slide/light/cover-back: prepare adjacent page under the
      // opaque current snapshot (<= 60 ms cap) so the incoming page is crisp.
      prepareAdjacentPageIfNeeded(session: session, direction: direction)
      programmaticPrepareFallbackWorkItem?.cancel()
      let fallback = DispatchWorkItem { [weak self] in
        guard let self = self,
          self.activeSession === session,
          !session.isSettling
        else {
          return
        }
        self.settleSession(session: session, commit: true, velocityX: 0)
      }
      programmaticPrepareFallbackWorkItem = fallback
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.06, execute: fallback)
    }
  }

  private func mountSessionViews(session: ActiveOverlaySession, currentSnapshot: UIView) {
    let rect = session.pageRect
    let bounds = CGRect(origin: .zero, size: rect.size)

    CATransaction.begin()
    CATransaction.setDisableActions(true)

    pageTurnHostView.frame = rect
    underContainer.frame = bounds
    dimView.frame = bounds
    topContainer.frame = bounds
    currentSnapshotHost.frame = bounds
    adjacentImageView.frame = bounds

    currentSnapshotView?.removeFromSuperview()
    currentSnapshot.frame = bounds
    currentSnapshot.isUserInteractionEnabled = false
    currentSnapshotHost.addSubview(currentSnapshot)
    currentSnapshotView = currentSnapshot

    configureLayerOrder(session: session)
    pageTurnHostView.isHidden = false

    CATransaction.commit()
  }

  private func configureLayerOrder(session: ActiveOverlaySession) {
    let bounds = CGRect(origin: .zero, size: session.pageRect.size)
    let targetKey = session.targetKey(for: session.direction)
    let isCross = session.isCrossChapter(for: session.direction)
    let cachedImage = isCross ? nil : cachedSnapshot(forKey: targetKey)

    currentSnapshotHost.removeFromSuperview()
    adjacentImageView.removeFromSuperview()
    currentSnapshotHost.layer.transform = CATransform3DIdentity
    adjacentImageView.layer.transform = CATransform3DIdentity
    underContainer.layer.transform = CATransform3DIdentity
    topContainer.layer.transform = CATransform3DIdentity
    currentSnapshotHost.frame = bounds
    adjacentImageView.frame = bounds

    if let image = cachedImage {
      cacheHits += 1
      adjacentImageView.image = image
      adjacentImageView.backgroundColor = session.bgColor
      session.hasAdjacentImage = true
    } else {
      if !isCross { cacheMisses += 1 }
      adjacentImageView.image = nil
      adjacentImageView.backgroundColor = isCross ? session.bgColor : .clear
      session.hasAdjacentImage = false
    }

    switch session.turnStyle {
    case .cover:
      if session.direction > 0 {
        // Forward cover: current page slides off on top; adjacent sits underneath.
        underContainer.addSubview(adjacentImageView)
        topContainer.addSubview(currentSnapshotHost)
        // Keep host transparent until adjacent image is ready so live WebView
        // (shifted to N+1 by `onPrepare`) is visible behind the sliding sheet.
        pageTurnHostView.backgroundColor = (session.hasAdjacentImage || isCross)
          ? session.bgColor
          : .clear
        if !session.hasAdjacentImage && !isCross {
          adjacentImageView.backgroundColor = .clear
        }
      } else {
        // Backward cover: current page stays underneath; previous page slides in on top.
        underContainer.addSubview(currentSnapshotHost)
        topContainer.addSubview(adjacentImageView)
        adjacentImageView.backgroundColor = session.bgColor
        pageTurnHostView.backgroundColor = session.bgColor
      }
      coverShadowView.isHidden = false
      seamShadowView.isHidden = true

    case .slide:
      underContainer.addSubview(currentSnapshotHost)
      topContainer.addSubview(adjacentImageView)
      adjacentImageView.backgroundColor = session.bgColor
      pageTurnHostView.backgroundColor = session.bgColor
      coverShadowView.isHidden = true
      seamShadowView.isHidden = false

    case .light:
      underContainer.addSubview(currentSnapshotHost)
      topContainer.addSubview(adjacentImageView)
      adjacentImageView.backgroundColor = session.bgColor
      pageTurnHostView.backgroundColor = session.bgColor
      coverShadowView.isHidden = true
      seamShadowView.isHidden = true
    }

    dimView.alpha = 0
  }

  private func switchSessionDirection(session: ActiveOverlaySession, to newDir: Int) {
    session.direction = newDir
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    configureLayerOrder(session: session)
    CATransaction.commit()
    prepareAdjacentPageIfNeeded(session: session, direction: newDir)
  }

  private func prepareAdjacentPageIfNeeded(session: ActiveOverlaySession, direction: Int) {
    guard !session.isCrossChapter(for: direction) else { return }
    guard !session.hasAdjacentImage else { return }
    guard !session.preparedDirections.contains(direction) else { return }
    session.preparedDirections.insert(direction)
    evaluateJS("window.__lanternPageTurnOverlay?.onPrepare(\(session.token), \(direction))")
  }

  private func applyDragFrame(session: ActiveOverlaySession, dx: CGFloat) {
    let width = max(1.0, session.pageRect.width)
    let height = max(1.0, session.pageRect.height)
    let progress = min(1.0, max(0.0, abs(dx) / width))

    CATransaction.begin()
    CATransaction.setDisableActions(true)
    applyVisualState(
      style: session.turnStyle,
      direction: session.direction,
      dx: dx,
      progress: progress,
      width: width,
      height: height
    )
    CATransaction.commit()
  }

  private func applyVisualState(
    style: OverlayTurnStyle,
    direction: Int,
    dx: CGFloat,
    progress: CGFloat,
    width: CGFloat,
    height: CGFloat
  ) {
    switch style {
    case .cover:
      if direction > 0 {
        topContainer.transform = CGAffineTransform(translationX: dx, y: 0)
        underContainer.transform = CGAffineTransform(
          translationX: -Self.coverUnderShiftRatio * width * (1.0 - progress),
          y: 0
        )
        dimView.alpha = Self.coverMaxDimOpacity * (1.0 - progress)
        coverShadowView.frame = CGRect(
          x: width + dx,
          y: 0,
          width: Self.coverShadowWidthPt,
          height: height
        )
        coverShadowView.alpha = progress > 0.002 && progress < 0.998
          ? min(1.0, sin(progress * .pi) * 1.35)
          : 0
      } else {
        let topX = -width + dx
        topContainer.transform = CGAffineTransform(translationX: topX, y: 0)
        underContainer.transform = CGAffineTransform(
          translationX: -Self.coverUnderShiftRatio * width * progress,
          y: 0
        )
        dimView.alpha = Self.coverMaxDimOpacity * progress
        coverShadowView.frame = CGRect(
          x: dx,
          y: 0,
          width: Self.coverShadowWidthPt,
          height: height
        )
        coverShadowView.alpha = progress > 0.002 && progress < 0.998
          ? min(1.0, sin(progress * .pi) * 1.35)
          : 0
      }

    case .slide:
      underContainer.transform = CGAffineTransform(translationX: dx, y: 0)
      let adjX = direction > 0 ? (width + dx) : (-width + dx)
      topContainer.transform = CGAffineTransform(translationX: adjX, y: 0)
      dimView.alpha = 0
      let seamX = direction > 0 ? (width + dx) : dx
      seamShadowView.frame = CGRect(
        x: seamX,
        y: 0,
        width: Self.seamShadowWidthPt,
        height: height
      )
      seamShadowView.alpha = sin(progress * .pi) * 0.55

    case .light:
      underContainer.transform = CGAffineTransform(translationX: dx, y: 0)
      let adjX = direction > 0 ? (width + dx) : (-width + dx)
      topContainer.transform = CGAffineTransform(translationX: adjX, y: 0)
      dimView.alpha = 0
    }
  }

  private func settleSession(session: ActiveOverlaySession, commit: Bool, velocityX: CGFloat) {
    session.isSettling = true
    session.committed = commit

    let width = max(1.0, session.pageRect.width)
    let height = max(1.0, session.pageRect.height)
    let targetDx: CGFloat = commit ? (session.direction > 0 ? -width : width) : 0
    let targetProgress: CGFloat = commit ? 1.0 : 0.0
    let remainDist = abs(targetDx - session.currentDx)
    let remainFraction = min(1.0, remainDist / width)

    let duration = max(
      0.12,
      session.turnStyle.baseSettleDuration * (0.45 + 0.55 * Double(remainFraction))
    )

    // Normalize velocity along the remaining displacement vector for
    // critically-damped `UISpringTimingParameters` (zero overshoot).
    let signedRemaining = targetDx - session.currentDx
    let rawInitialVel: CGFloat = abs(signedRemaining) > 1.0
      ? (velocityX / signedRemaining)
      : 0
    let clampedInitialVel = max(-10.0, min(10.0, rawInitialVel))

    // Notify JS immediately so WebView commits/loads in parallel with the
    // 120 Hz UIKit spring animation.
    if commit {
      sessionsCommitted += 1
      evaluateJS("window.__lanternPageTurnOverlay?.onCommit(\(session.token), \(session.direction))")
    } else {
      sessionsCancelled += 1
      evaluateJS("window.__lanternPageTurnOverlay?.onCancel(\(session.token))")
    }

    let timing = UISpringTimingParameters(
      dampingRatio: 1.0,
      initialVelocity: CGVector(dx: clampedInitialVel, dy: 0)
    )
    // `UIViewPropertyAnimator` automatically adapts to the display's native
    // refresh rate (up to 120 Hz on ProMotion iPhones with
    // `CADisableMinimumFrameDurationOnPhone = true`, 60 Hz on 60 Hz devices).
    let animator = UIViewPropertyAnimator(duration: duration, timingParameters: timing)
    animator.addAnimations { [weak self] in
      self?.applyVisualState(
        style: session.turnStyle,
        direction: session.direction,
        dx: targetDx,
        progress: targetProgress,
        width: width,
        height: height
      )
    }
    animator.addCompletion { [weak self] _ in
      Task { @MainActor in
        guard let self = self, self.activeSession === session else { return }
        session.springFinished = true
        self.tryCompleteSession(session)
      }
    }
    activeAnimator = animator
    animator.startAnimation()

    // Safety fallback so a stuck JS callback can never freeze the overlay on screen.
    settleFallbackWorkItem?.cancel()
    let fallback = DispatchWorkItem { [weak self] in
      guard let self = self, self.activeSession === session else { return }
      self.finishActiveSessionImmediately()
    }
    settleFallbackWorkItem = fallback
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.settleFallbackSec, execute: fallback)
  }

  private func tryCompleteSession(_ session: ActiveOverlaySession) {
    guard activeSession === session else { return }
    guard session.springFinished && session.jsSettled else { return }
    finishActiveSessionImmediately()
  }

  private func finishActiveSessionImmediately() {
    settleFallbackWorkItem?.cancel()
    settleFallbackWorkItem = nil
    programmaticPrepareFallbackWorkItem?.cancel()
    programmaticPrepareFallbackWorkItem = nil

    if let animator = activeAnimator {
      animator.stopAnimation(true)
      activeAnimator = nil
    }

    let finishedKey = currentPageKey
    activeSession = nil

    CATransaction.begin()
    CATransaction.setDisableActions(true)
    pageTurnHostView.isHidden = true
    pageTurnHostView.backgroundColor = .clear
    underContainer.transform = .identity
    topContainer.transform = .identity
    dimView.alpha = 0
    coverShadowView.isHidden = true
    seamShadowView.isHidden = true
    currentSnapshotView?.removeFromSuperview()
    currentSnapshotView = nil
    adjacentImageView.image = nil
    CATransaction.commit()

    if !finishedKey.isEmpty {
      scheduleIdleCurrentPageCapture(pageKey: finishedKey)
    }
  }

  private func teardownActiveSession(notifyJS: Bool) {
    cancelIdleCapture()
    if let session = activeSession, notifyJS && !session.isSettling {
      evaluateJS("window.__lanternPageTurnOverlay?.onCancel(\(session.token))")
    }
    finishActiveSessionImmediately()
  }

  // MARK: - Background Snapshot Capture & LRU Cache

  private func capturePreparedNeighbor(token: Int, targetKey: String, pageRect: CGRect) {
    guard isPhone,
      let webview = webview,
      let session = activeSession,
      session.token == token,
      pageRect.width > 1,
      pageRect.height > 1
    else {
      return
    }

    let config = WKSnapshotConfiguration()
    config.rect = pageRect
    config.snapshotWidth = NSNumber(value: Double(pageRect.width))
    config.afterScreenUpdates = true

    webview.takeSnapshot(with: config) { [weak self] image, _ in
      Task { @MainActor in
        guard let self = self, let image = image else { return }
        if !targetKey.isEmpty {
          self.storeSnapshot(image, forKey: targetKey)
        }
        guard let current = self.activeSession, current.token == token else { return }
        if current.targetKey(for: current.direction) == targetKey {
          self.adjacentImageView.image = image
          self.adjacentImageView.backgroundColor = current.bgColor
          self.pageTurnHostView.backgroundColor = current.bgColor
          current.hasAdjacentImage = true
          if current.isProgrammatic && !current.isSettling {
            self.programmaticPrepareFallbackWorkItem?.cancel()
            self.programmaticPrepareFallbackWorkItem = nil
            self.settleSession(session: current, commit: true, velocityX: 0)
          }
        }
      }
    }
  }

  private func scheduleIdleCurrentPageCapture(pageKey: String) {
    cancelIdleCapture()
    guard isPhone,
      isConfigEnabled,
      coordinator?.isReaderMode == true,
      !pageKey.isEmpty,
      currentPageRect.width > 1,
      currentPageRect.height > 1,
      snapshotCache[pageKey] == nil
    else {
      return
    }

    let captureRect = currentPageRect
    let work = DispatchWorkItem { [weak self] in
      guard let self = self,
        self.isConfigEnabled,
        self.coordinator?.isReaderMode == true,
        self.activeSession == nil,
        self.currentPageKey == pageKey,
        self.inFlightCaptureKey != pageKey,
        let webview = self.webview
      else {
        return
      }
      self.inFlightCaptureKey = pageKey
      let config = WKSnapshotConfiguration()
      config.rect = captureRect
      config.snapshotWidth = NSNumber(value: Double(captureRect.width))
      config.afterScreenUpdates = false
      webview.takeSnapshot(with: config) { [weak self] image, _ in
        Task { @MainActor in
          guard let self = self else { return }
          if self.inFlightCaptureKey == pageKey {
            self.inFlightCaptureKey = nil
          }
          guard let image = image,
            self.isConfigEnabled,
            self.coordinator?.isReaderMode == true,
            self.currentPageKey == pageKey
          else {
            return
          }
          self.storeSnapshot(image, forKey: pageKey)
        }
      }
    }
    idleCaptureWorkItem = work
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.idleCaptureDelaySec, execute: work)
  }

  private func cancelIdleCapture() {
    idleCaptureWorkItem?.cancel()
    idleCaptureWorkItem = nil
  }

  private func cachedSnapshot(forKey key: String) -> UIImage? {
    guard !key.isEmpty, let image = snapshotCache[key] else { return nil }
    if let idx = snapshotOrder.firstIndex(of: key) {
      snapshotOrder.remove(at: idx)
      snapshotOrder.append(key)
    }
    return image
  }

  private func storeSnapshot(_ image: UIImage, forKey key: String) {
    guard !key.isEmpty else { return }
    snapshotCache[key] = image
    if let idx = snapshotOrder.firstIndex(of: key) {
      snapshotOrder.remove(at: idx)
    }
    snapshotOrder.append(key)
    while snapshotOrder.count > Self.maxCachedSnapshots {
      let oldest = snapshotOrder.removeFirst()
      snapshotCache.removeValue(forKey: oldest)
    }
  }

  private func clearSnapshotCache() {
    cancelIdleCapture()
    inFlightCaptureKey = nil
    snapshotCache.removeAll()
    snapshotOrder.removeAll()
  }

  // MARK: - Main-Thread WKScriptMessageHandler Protocol

  public func handleScriptMessage(_ body: Any) {
    guard let dict = body as? [String: Any],
      let type = dict["t"] as? String
    else {
      return
    }

    switch type {
    case "config":
      let enabled = (dict["enabled"] as? Bool) ?? false
      let selection = (dict["selectionActive"] as? Bool) ?? isSelectionActive
      let prevEnabled = isConfigEnabled
      isConfigEnabled = enabled
      isSelectionActive = selection
      if let key = dict["pageKey"] as? String {
        currentPageKey = key
      }
      if let rect = Self.parseRect(dict["pageRect"]) {
        if abs(rect.width - currentPageRect.width) > 0.5
          || abs(rect.height - currentPageRect.height) > 0.5
        {
          clearSnapshotCache()
        }
        currentPageRect = rect
      }
      if let bgStr = dict["bgHex"] as? String, let color = Self.parseCssColor(bgStr) {
        currentBgColor = color
      }
      if let dark = dict["isDark"] as? Bool {
        currentIsDark = dark
      }
      if !enabled {
        teardownActiveSession(notifyJS: false)
        armedTouch = nil
        clearSnapshotCache()
      } else if !prevEnabled || !currentPageKey.isEmpty {
        scheduleIdleCurrentPageCapture(pageKey: currentPageKey)
      }
      updateRecognizerEnabledState()

    case "selection":
      let active = (dict["active"] as? Bool) ?? false
      isSelectionActive = active
      if active {
        armedTouch = nil
        if let session = activeSession, !session.isSettling {
          settleSession(session: session, commit: false, velocityX: 0)
        }
      }
      updateRecognizerEnabledState()

    case "touchArm":
      guard isPhone,
        isConfigEnabled,
        coordinator?.isReaderMode == true,
        !UIAccessibility.isReduceMotionEnabled,
        !isSelectionActive,
        let armed = parseArmedContext(dict)
      else {
        return
      }
      armedTouch = armed
      currentPageKey = armed.pageKey
      currentPageRect = armed.pageRect
      currentBgColor = armed.bgColor
      currentIsDark = armed.isDark

    case "touchDisarm":
      armedTouch = nil
      if let session = activeSession, !session.isSettling {
        settleSession(session: session, commit: false, velocityX: 0)
      }

    case "neighborReady":
      let token = (dict["token"] as? NSNumber)?.intValue ?? 0
      let targetKey = (dict["targetKey"] as? String) ?? ""
      let rect = Self.parseRect(dict["pageRect"]) ?? currentPageRect
      capturePreparedNeighbor(token: token, targetKey: targetKey, pageRect: rect)

    case "turn":
      let dir = (dict["dir"] as? NSNumber)?.intValue ?? 1
      guard let armed = parseArmedContext(dict) else {
        let token = (dict["token"] as? NSNumber)?.intValue ?? 0
        notifyJSProgrammaticFallback(token: token, dir: dir)
        return
      }
      startProgrammaticTurn(armed: armed, direction: dir >= 0 ? 1 : -1)

    case "landed":
      let token = (dict["token"] as? NSNumber)?.intValue ?? 0
      if let key = dict["pageKey"] as? String {
        currentPageKey = key
      }
      if let rect = Self.parseRect(dict["pageRect"]) {
        currentPageRect = rect
      }
      if let session = activeSession, session.token == token {
        session.jsSettled = true
        tryCompleteSession(session)
      } else if !currentPageKey.isEmpty {
        scheduleIdleCurrentPageCapture(pageKey: currentPageKey)
      }

    case "cancelled":
      let token = (dict["token"] as? NSNumber)?.intValue ?? 0
      if let session = activeSession, session.token == token {
        session.jsSettled = true
        tryCompleteSession(session)
      }

    case "invalidateCache":
      clearSnapshotCache()
      if let key = dict["pageKey"] as? String {
        currentPageKey = key
      }
      if isConfigEnabled && activeSession == nil && !currentPageKey.isEmpty {
        scheduleIdleCurrentPageCapture(pageKey: currentPageKey)
      }

    case "inspect":
      publishInspectionSnapshot()

    default:
      break
    }
  }

  private func parseArmedContext(_ dict: [String: Any]) -> ArmedTouchContext? {
    guard let rect = Self.parseRect(dict["pageRect"]),
      rect.width > 1,
      rect.height > 1
    else {
      return nil
    }
    let token = (dict["token"] as? NSNumber)?.intValue ?? 0
    let canPrev = (dict["canPrev"] as? Bool) ?? false
    let canNext = (dict["canNext"] as? Bool) ?? false
    let prevIsCross = (dict["prevIsCrossChapter"] as? Bool) ?? false
    let nextIsCross = (dict["nextIsCrossChapter"] as? Bool) ?? false
    let styleRaw = (dict["turnStyle"] as? String) ?? "cover"
    let style = OverlayTurnStyle(rawValue: styleRaw) ?? .cover
    let pageKey = (dict["pageKey"] as? String) ?? ""
    let prevKey = (dict["prevKey"] as? String) ?? ""
    let nextKey = (dict["nextKey"] as? String) ?? ""
    let bgColor = Self.parseCssColor((dict["bgHex"] as? String) ?? "") ?? currentBgColor
    let isDark = (dict["isDark"] as? Bool) ?? currentIsDark
    return ArmedTouchContext(
      token: token,
      armedAt: CACurrentMediaTime(),
      canPrev: canPrev,
      canNext: canNext,
      prevIsCrossChapter: prevIsCross,
      nextIsCrossChapter: nextIsCross,
      turnStyle: style,
      pageKey: pageKey,
      prevKey: prevKey,
      nextKey: nextKey,
      pageRect: rect,
      bgColor: bgColor,
      isDark: isDark
    )
  }

  private func notifyJSProgrammaticFallback(token: Int, dir: Int) {
    evaluateJS("window.__lanternPageTurnOverlay?.onCommit(\(token), \(dir))")
  }

  private func evaluateJS(_ script: String) {
    webview?.evaluateJavaScript(script, completionHandler: nil)
  }

  private func currentDisplayMaxFps() -> Int {
    let fps = webview?.window?.screen.maximumFramesPerSecond
      ?? UIScreen.main.maximumFramesPerSecond
    return max(60, fps)
  }

  /// Adaptive frame-rate range derived from the active screen's hardware cap
  /// (60 Hz on standard displays, up to 120 Hz on ProMotion) — never hardcoded.
  @available(iOS 15.0, *)
  private func adaptivePreferredFrameRateRange() -> CAFrameRateRange {
    let maxFps = Float(currentDisplayMaxFps())
    return CAFrameRateRange(minimum: 60, maximum: maxFps, preferred: maxFps)
  }

  private func publishInspectionSnapshot() {
    let maxFps = currentDisplayMaxFps()
    let payload: [String: Any] = [
      "isPhone": isPhone,
      "enabled": isConfigEnabled,
      "readerMode": coordinator?.isReaderMode ?? false,
      "panRecognizerEnabled": panRecognizer?.isEnabled ?? false,
      "hostHidden": pageTurnHostView.isHidden,
      "selectionActive": isSelectionActive,
      "sessionsStarted": sessionsStarted,
      "sessionsCommitted": sessionsCommitted,
      "sessionsCancelled": sessionsCancelled,
      "cacheCount": snapshotCache.count,
      "cacheHits": cacheHits,
      "cacheMisses": cacheMisses,
      "maxFramesPerSecond": maxFps,
      "zeroGlass": true,
    ]
    guard let data = try? JSONSerialization.data(withJSONObject: payload),
      let json = String(data: data, encoding: .utf8)
    else {
      return
    }
    evaluateJS("window.__lanternPageTurnOverlayNativeStats = \(json)")
  }

  // MARK: - Pure Decision & Color Helpers

  private static func shouldCommitTurn(
    dx: CGFloat,
    width: CGFloat,
    velocityX: CGFloat,
    direction: Int,
    canPrev: Bool,
    canNext: Bool,
    style: OverlayTurnStyle
  ) -> Bool {
    guard width > 1 else { return false }
    let progress = abs(dx) / width
    let flick = style.flickVelocityPtPerSec
    if direction > 0 {
      guard canNext else { return false }
      if velocityX > flick { return false }
      if velocityX < -flick { return true }
      return dx < 0 && progress >= style.commitThreshold
    } else {
      guard canPrev else { return false }
      if velocityX < -flick { return false }
      if velocityX > flick { return true }
      return dx > 0 && progress >= style.commitThreshold
    }
  }

  private static func parseRect(_ raw: Any?) -> CGRect? {
    guard let dict = raw as? [String: Any],
      let x = (dict["x"] as? NSNumber)?.doubleValue,
      let y = (dict["y"] as? NSNumber)?.doubleValue,
      let width = (dict["width"] as? NSNumber)?.doubleValue,
      let height = (dict["height"] as? NSNumber)?.doubleValue,
      x.isFinite, y.isFinite, width.isFinite, height.isFinite
    else {
      return nil
    }
    return CGRect(x: x, y: y, width: width, height: height)
  }

  private static func parseCssColor(_ raw: String) -> UIColor? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if trimmed.isEmpty || trimmed == "transparent" { return nil }

    if trimmed.hasPrefix("#") {
      let hex = String(trimmed.dropFirst())
      var value: UInt64 = 0
      guard Scanner(string: hex).scanHexInt64(&value) else { return nil }
      if hex.count == 6 {
        return UIColor(
          red: CGFloat((value >> 16) & 0xff) / 255.0,
          green: CGFloat((value >> 8) & 0xff) / 255.0,
          blue: CGFloat(value & 0xff) / 255.0,
          alpha: 1.0
        )
      }
      if hex.count == 3 {
        let r = CGFloat((value >> 8) & 0xf) / 15.0
        let g = CGFloat((value >> 4) & 0xf) / 15.0
        let b = CGFloat(value & 0xf) / 15.0
        return UIColor(red: r, green: g, blue: b, alpha: 1.0)
      }
      return nil
    }

    if trimmed.hasPrefix("rgb(") || trimmed.hasPrefix("rgba(") {
      guard let open = trimmed.firstIndex(of: "("),
        let close = trimmed.lastIndex(of: ")"),
        open < close
      else {
        return nil
      }
      let parts = trimmed[trimmed.index(after: open)..<close]
        .split(separator: ",")
        .map { $0.trimmingCharacters(in: .whitespaces) }
      guard parts.count >= 3,
        let r = Double(parts[0]),
        let g = Double(parts[1]),
        let b = Double(parts[2])
      else {
        return nil
      }
      let a = parts.count >= 4 ? (Double(parts[3]) ?? 1.0) : 1.0
      if a <= 0.01 { return nil }
      return UIColor(
        red: CGFloat(max(0, min(255, r))) / 255.0,
        green: CGFloat(max(0, min(255, g))) / 255.0,
        blue: CGFloat(max(0, min(255, b))) / 255.0,
        alpha: CGFloat(max(0, min(1, a)))
      )
    }

    return nil
  }
}
