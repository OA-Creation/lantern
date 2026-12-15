// 120 Hz native UIKit book-open & symmetric book-close transition overlay for iPhone.
//
// Design: Apple Books-style "Single-Sweep Full-Bleed Zoom-Morph"
// - Strictly iPhone-only (`UIDevice.current.userInterfaceIdiom == .phone`).
//   On iPad, the script message handler is not installed so JS keeps its existing path.
// - Zero glass / zero blur: plain `UIView` / `UIImageView` / `CALayer` only, hosted
//   directly on `rootView` above `overlayView` during transition and completely hidden
//   and emptied once settled, preserving `NativeChromeCoordinator`'s reader zero-glass invariant.
// - Non-blocking (`isUserInteractionEnabled = false`) and interruptible at any frame
//   (rapid taps, immediate back navigation, size-class change, or hard timeout).
// - Reduce Motion (`UIAccessibility.isReduceMotionEnabled` or JS `reducedMotion`) falls
//   back to a crisp short cross-fade with zero geometric zoom.

import QuartzCore
import UIKit
import WebKit

private final class WeakBookTransitionScriptHandler: NSObject, WKScriptMessageHandler {
  weak var target: NativeBookTransitionOverlay?

  init(target: NativeBookTransitionOverlay) {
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

/// Subtle left book-spine highlight strip (plain linear gradient, zero blur/glass).
private final class BookTransitionSpineView: UIView {
  override class var layerClass: AnyClass { CAGradientLayer.self }

  private var gradientLayer: CAGradientLayer {
    layer as! CAGradientLayer
  }

  override init(frame: CGRect) {
    super.init(frame: frame)
    isUserInteractionEnabled = false
    backgroundColor = .clear
    gradientLayer.startPoint = CGPoint(x: 0, y: 0.5)
    gradientLayer.endPoint = CGPoint(x: 1, y: 0.5)
    gradientLayer.colors = [
      UIColor.black.withAlphaComponent(0.22).cgColor,
      UIColor.black.withAlphaComponent(0.06).cgColor,
      UIColor.white.withAlphaComponent(0.08).cgColor,
      UIColor.clear.cgColor,
    ]
    gradientLayer.locations = [0.0, 0.045, 0.06, 0.095]
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }
}

private enum TransitionKind {
  case open
  case close
}

private final class ActiveTransitionSession {
  let token: Int
  let kind: TransitionKind
  let bookId: String
  let reducedMotion: Bool
  let startedAt: CFTimeInterval

  var paperColor: UIColor
  var expandFinished = false
  var coverFadeFinished = false
  var readerReady = false
  var handoffStarted = false

  // Close-specific state
  var readerMelted = false
  var closeCommitted = false
  var closeTargetRect: CGRect?
  var closeTargetRadius: CGFloat = 8.0
  var closeShrinkStarted = false

  // Owned subviews for this session
  var shelfBackdropView: UIView?
  var shelfSnapshotView: UIView?
  var shelfDimView: UIView?
  var paperCard: UIView?
  var coverContainer: UIView?
  var coverImageView: UIImageView?
  var coverFallbackSnapshot: UIView?
  var closeSnapshotCover: UIView?
  var readerSnapshotView: UIView?
  var slowIndicator: UIActivityIndicatorView?

  var animators: [UIViewPropertyAnimator] = []
  var pendingWorkItems: [DispatchWorkItem] = []

  init(
    token: Int,
    kind: TransitionKind,
    bookId: String,
    paperColor: UIColor,
    reducedMotion: Bool
  ) {
    self.token = token
    self.kind = kind
    self.bookId = bookId
    self.paperColor = paperColor
    self.reducedMotion = reducedMotion
    self.startedAt = CACurrentMediaTime()
  }

  func addAnimator(_ animator: UIViewPropertyAnimator) {
    animators.append(animator)
  }

  func schedule(after delay: TimeInterval, block: @escaping @MainActor () -> Void) {
    let item = DispatchWorkItem {
      Task { @MainActor in
        block()
      }
    }
    pendingWorkItems.append(item)
    DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: item)
  }

  func cancelAll() {
    for item in pendingWorkItems {
      item.cancel()
    }
    pendingWorkItems.removeAll()
    for animator in animators {
      animator.stopAnimation(true)
    }
    animators.removeAll()
  }
}

@MainActor
@objc(NativeBookTransitionOverlay)
public final class NativeBookTransitionOverlay: NSObject, ChromeOverlayModule {
  public static let messageHandlerName = "lanternBookTransition"

  // Timing constants aligned with Apple Books single-sweep zoom-morph spec.
  private static let openExpandDuration: TimeInterval = 0.36
  private static let openCoverFadeDuration: TimeInterval = 0.19
  private static let openHandoffFadeDuration: TimeInterval = 0.10
  private static let openSlowSpinnerDelay: TimeInterval = 0.45
  private static let openHardTimeout: TimeInterval = 2.85

  private static let closeReaderMeltDuration: TimeInterval = 0.09
  private static let closeShrinkDuration: TimeInterval = 0.36
  private static let closeCoverRevealDelay: TimeInterval = 0.04
  private static let closeCoverRevealDuration: TimeInterval = 0.22
  private static let closeFallbackFadeDuration: TimeInterval = 0.22
  private static let closeCommitTimeout: TimeInterval = 0.50
  private static let closeHardTimeout: TimeInterval = 1.60
  private static let closeRevealEarlyOffset: TimeInterval = 0.24
  private static let closeRevealSettleDelay: TimeInterval = 0.05

  private static let reducedOpenFadeInDuration: TimeInterval = 0.12
  private static let reducedOpenFadeOutDuration: TimeInterval = 0.12
  private static let reducedCloseFadeOutDuration: TimeInterval = 0.14

  private static let shelfDimAlpha: CGFloat = 0.14
  private static let shelfRecedeScale: CGFloat = 0.96
  private static let fallbackScale: CGFloat = 0.94
  private static let maxCornerRadius: CGFloat = 24.0
  private static let maxCachedCoverSnapshots: Int = 4

  public nonisolated var moduleName: String { "NativeBookTransitionOverlay" }

  private weak var coordinator: NativeChromeCoordinator?
  private weak var webview: WKWebView?

  private let isPhone: Bool = UIDevice.current.userInterfaceIdiom == .phone
  private let hostView = UIView()
  private var activeSession: ActiveTransitionSession?
  private var cachedCoverSnapshots: [String: UIView] = [:]
  private var cachedCoverOrder: [String] = []

  // Diagnostic counters surfaced via `inspect`.
  private var opensStarted: Int = 0
  private var opensCompleted: Int = 0
  private var opensCancelled: Int = 0
  private var closesStarted: Int = 0
  private var closesCompleted: Int = 0
  private var closesCancelled: Int = 0
  private var lastReducedMotion: Bool = false

  public required override init() {
    super.init()
  }

  deinit {
    NotificationCenter.default.removeObserver(self)
  }

  // MARK: - ChromeOverlayModule

  public func attach(to coordinator: NativeChromeCoordinator) {
    self.coordinator = coordinator
    guard isPhone, let webview = coordinator.webview else { return }
    self.webview = webview

    let handler = WeakBookTransitionScriptHandler(target: self)
    webview.configuration.userContentController.removeScriptMessageHandler(
      forName: Self.messageHandlerName
    )
    webview.configuration.userContentController.add(handler, name: Self.messageHandlerName)

    hostView.isHidden = true
    hostView.isUserInteractionEnabled = false
    hostView.clipsToBounds = true
    hostView.backgroundColor = .clear
    hostView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    hostView.accessibilityIdentifier = "lantern.nativeBookTransitionOverlay"

    if let rootView = coordinator.rootViewController?.view ?? webview.superview {
      hostView.frame = rootView.bounds
      rootView.addSubview(hostView)
    }

    NotificationCenter.default.addObserver(
      self,
      selector: #selector(handleMemoryWarning),
      name: UIApplication.didReceiveMemoryWarningNotification,
      object: nil
    )
  }

  public func sizeClassDidChange(_ sizeClass: String) {
    if activeSession != nil {
      teardownActiveSession(wasCancelled: true)
    }
    clearCachedCoverSnapshots()
  }

  @objc private func handleMemoryWarning() {
    clearCachedCoverSnapshots()
  }

  private func storeCoverSnapshot(_ view: UIView, forBookId bookId: String) {
    guard !bookId.isEmpty else { return }
    cachedCoverSnapshots[bookId] = view
    if let idx = cachedCoverOrder.firstIndex(of: bookId) {
      cachedCoverOrder.remove(at: idx)
    }
    cachedCoverOrder.append(bookId)
    while cachedCoverOrder.count > Self.maxCachedCoverSnapshots {
      let oldest = cachedCoverOrder.removeFirst()
      cachedCoverSnapshots.removeValue(forKey: oldest)
    }
  }

  private func clearCachedCoverSnapshots() {
    cachedCoverSnapshots.removeAll()
    cachedCoverOrder.removeAll()
  }

  // MARK: - Message Dispatch

  public func handleScriptMessage(_ body: Any) {
    guard isPhone,
      let dict = body as? [String: Any],
      let type = dict["t"] as? String
    else {
      return
    }

    switch type {
    case "startOpen":
      handleStartOpen(dict)
    case "updatePaperColor":
      handleUpdatePaperColor(dict)
    case "openReady":
      handleOpenReady(dict)
    case "startClose":
      handleStartClose(dict)
    case "commitClose":
      handleCommitClose(dict)
    case "cancel":
      let token = (dict["token"] as? NSNumber)?.intValue
      if let token = token, let active = activeSession, active.token != token {
        return
      }
      if activeSession != nil {
        teardownActiveSession(wasCancelled: true)
      }
    case "inspect":
      publishInspectionSnapshot()
    default:
      break
    }
  }

  // MARK: - Open Flow

  private func handleStartOpen(_ dict: [String: Any]) {
    guard let webview = webview,
      let rootView = coordinator?.rootViewController?.view ?? webview.superview
    else {
      return
    }

    if activeSession != nil {
      teardownActiveSession(wasCancelled: true)
    }

    let token = (dict["token"] as? NSNumber)?.intValue ?? 0
    let bookId = (dict["bookId"] as? String) ?? ""
    let paperColor = Self.parseCssColor((dict["paperColor"] as? String) ?? "") ?? .systemBackground
    let jsReduced = (dict["reducedMotion"] as? Bool) ?? false
    let reducedMotion = jsReduced || UIAccessibility.isReduceMotionEnabled
    let sourceRectRaw = Self.parseRect(dict["sourceRect"])
    let cornerRadius = Self.clampCornerRadius((dict["cornerRadius"] as? NSNumber)?.doubleValue ?? 8.0)
    let coverPath = dict["coverPath"] as? String
    let coverSrc = dict["coverSrc"] as? String
    let title = dict["title"] as? String
    let author = dict["author"] as? String

    opensStarted += 1
    lastReducedMotion = reducedMotion

    let session = ActiveTransitionSession(
      token: token,
      kind: .open,
      bookId: bookId,
      paperColor: paperColor,
      reducedMotion: reducedMotion
    )
    activeSession = session

    prepareHostView(in: rootView)
    let fullBounds = hostView.bounds
    let webviewOriginInHost = webview.convert(CGPoint.zero, to: hostView)

    // Frame-0 shelf freeze (plain WKWebView snapshot, excluding native top/bottom bars).
    let shelfBackdrop = UIView(frame: fullBounds)
    shelfBackdrop.backgroundColor = coordinator?.surfaceColor ?? paperColor
    shelfBackdrop.isUserInteractionEnabled = false
    hostView.addSubview(shelfBackdrop)
    session.shelfBackdropView = shelfBackdrop

    if let shelfSnap = webview.resizableSnapshotView(
      from: webview.bounds,
      afterScreenUpdates: false,
      withCapInsets: .zero
    ) {
      shelfSnap.frame = CGRect(origin: webviewOriginInHost, size: webview.bounds.size)
      shelfSnap.isUserInteractionEnabled = false
      hostView.addSubview(shelfSnap)
      session.shelfSnapshotView = shelfSnap
    }

    let shelfDim = UIView(frame: fullBounds)
    shelfDim.backgroundColor = .black
    shelfDim.alpha = 0
    shelfDim.isUserInteractionEnabled = false
    hostView.addSubview(shelfDim)
    session.shelfDimView = shelfDim

    if reducedMotion {
      let paperCard = UIView(frame: fullBounds)
      paperCard.backgroundColor = paperColor
      paperCard.alpha = 0
      paperCard.isUserInteractionEnabled = false
      hostView.addSubview(paperCard)
      session.paperCard = paperCard
      session.coverFadeFinished = true

      // Freeze is mounted on screen — let JS mount `<Reader>` immediately at t ≈ 0 ms.
      evaluateJS("window.__lanternBookTransition?.onOpenFrozen(\(token))")

      let fadeIn = UIViewPropertyAnimator(duration: Self.reducedOpenFadeInDuration, curve: .linear) {
        paperCard.alpha = 1.0
      }
      fadeIn.addCompletion { [weak self] _ in
        Task { @MainActor in
          guard let self = self, self.activeSession === session else { return }
          session.expandFinished = true
          self.tryHandoffOpen(session)
        }
      }
      session.addAnimator(fadeIn)
      fadeIn.startAnimation()
      armOpenSafetyTimers(session)
      return
    }

    // Normal 120 Hz single-sweep full-bleed zoom-morph.
    let validSourceRect: CGRect? = sourceRectRaw.flatMap { raw in
      let translated = CGRect(
        x: raw.origin.x + webviewOriginInHost.x,
        y: raw.origin.y + webviewOriginInHost.y,
        width: raw.size.width,
        height: raw.size.height
      )
      guard translated.width > 2, translated.height > 2,
        translated.intersects(fullBounds)
      else {
        return nil
      }
      return translated
    }

    let paperCard = UIView()
    paperCard.clipsToBounds = true
    paperCard.backgroundColor = paperColor
    paperCard.isUserInteractionEnabled = false
    paperCard.layer.cornerCurve = .continuous

    if let srcRect = validSourceRect {
      paperCard.frame = srcRect
      paperCard.layer.cornerRadius = cornerRadius

      let coverContainer = UIView(frame: paperCard.bounds)
      coverContainer.autoresizingMask = [.flexibleWidth, .flexibleHeight]
      coverContainer.clipsToBounds = true
      coverContainer.isUserInteractionEnabled = false
      coverContainer.backgroundColor = .clear

      let rawLocalSource = CGRect(
        x: srcRect.origin.x - webviewOriginInHost.x,
        y: srcRect.origin.y - webviewOriginInHost.y,
        width: srcRect.width,
        height: srcRect.height
      )
      let localSource = rawLocalSource.intersection(webview.bounds)
      let isFullyInsideWebview =
        rawLocalSource.minX >= -1.0
        && rawLocalSource.minY >= -1.0
        && rawLocalSource.maxX <= webview.bounds.width + 1.0
        && rawLocalSource.maxY <= webview.bounds.height + 1.0

      // Cache a crisp Retina snapshot of the exact shelf cover only when the full
      // cover rect is unobstructed inside WKWebView bounds (never cache a clipped rect).
      if !bookId.isEmpty, isFullyInsideWebview, localSource.width > 2, localSource.height > 2,
        let cachedSnap = webview.resizableSnapshotView(
          from: localSource,
          afterScreenUpdates: false,
          withCapInsets: .zero
        )
      {
        cachedSnap.isUserInteractionEnabled = false
        storeCoverSnapshot(cachedSnap, forBookId: bookId)
      }

      if let image = Self.loadCoverImage(coverPath: coverPath, coverSrc: coverSrc) {
        let imageView = UIImageView(image: image)
        imageView.frame = coverContainer.bounds
        imageView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        imageView.contentMode = .scaleAspectFill
        imageView.clipsToBounds = true
        coverContainer.addSubview(imageView)
        session.coverImageView = imageView

        let spine = BookTransitionSpineView(frame: coverContainer.bounds)
        spine.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        coverContainer.addSubview(spine)
      } else {
        // Fallback for SVG / coverless books: crisp frame-0 snapshot of the
        // exact shelf slot, scaled uniformly so typography never stretches.
        if localSource.width > 2, localSource.height > 2,
          let slotSnap = webview.resizableSnapshotView(
            from: localSource,
            afterScreenUpdates: false,
            withCapInsets: .zero
          )
        {
          slotSnap.frame = coverContainer.bounds
          slotSnap.isUserInteractionEnabled = false
          coverContainer.addSubview(slotSnap)
          session.coverFallbackSnapshot = slotSnap
        } else {
          let fallbackCard = makeTypographicCoverView(
            frame: coverContainer.bounds,
            title: title,
            author: author,
            paperColor: paperColor
          )
          coverContainer.addSubview(fallbackCard)
        }
      }

      paperCard.addSubview(coverContainer)
      session.coverContainer = coverContainer
    } else {
      // Opened off-shelf (details page / command palette): clean full-bleed paper zoom-in.
      paperCard.frame = fullBounds
      paperCard.layer.cornerRadius = 16.0
      paperCard.alpha = 0
      paperCard.transform = CGAffineTransform(
        scaleX: Self.fallbackScale,
        y: Self.fallbackScale
      )
      session.coverFadeFinished = true
    }

    hostView.addSubview(paperCard)
    session.paperCard = paperCard

    // Frame-0 snapshot is live — unblock React Router to mount `<Reader>` immediately.
    evaluateJS("window.__lanternBookTransition?.onOpenFrozen(\(token))")

    let uniformFallbackScale: CGFloat = {
      guard let src = validSourceRect, src.width > 1, src.height > 1 else { return 1.0 }
      return max(fullBounds.width / src.width, fullBounds.height / src.height)
    }()

    // 1. Single-sweep critically damped 120 Hz spring expansion (zero overshoot).
    let spring = UISpringTimingParameters(dampingRatio: 1.0)
    let expandAnimator = UIViewPropertyAnimator(
      duration: Self.openExpandDuration,
      timingParameters: spring
    )
    expandAnimator.addAnimations {
      if validSourceRect != nil {
        let targetBounds = CGRect(origin: .zero, size: fullBounds.size)
        paperCard.frame = fullBounds
        paperCard.layer.cornerRadius = 0
        if let coverContainer = session.coverContainer {
          coverContainer.frame = targetBounds
          for sub in coverContainer.subviews where sub !== session.coverFallbackSnapshot {
            sub.frame = targetBounds
          }
        }
        if let slotSnap = session.coverFallbackSnapshot {
          slotSnap.center = CGPoint(x: fullBounds.midX, y: fullBounds.midY)
          slotSnap.transform = CGAffineTransform(
            scaleX: uniformFallbackScale,
            y: uniformFallbackScale
          )
        }
      } else {
        paperCard.transform = .identity
        paperCard.alpha = 1.0
        paperCard.layer.cornerRadius = 0
      }
      session.shelfSnapshotView?.transform = CGAffineTransform(
        scaleX: Self.shelfRecedeScale,
        y: Self.shelfRecedeScale
      )
      shelfDim.alpha = Self.shelfDimAlpha
    }
    expandAnimator.addCompletion { [weak self] _ in
      Task { @MainActor in
        guard let self = self, self.activeSession === session else { return }
        session.expandFinished = true
        self.tryHandoffOpen(session)
      }
    }
    session.addAnimator(expandAnimator)
    expandAnimator.startAnimation()

    // 2. First-half (0 -> 190 ms) cover melt into pure reading paper while in motion.
    if let coverContainer = session.coverContainer {
      let coverFade = UIViewPropertyAnimator(
        duration: Self.openCoverFadeDuration,
        curve: .easeOut
      ) {
        coverContainer.alpha = 0
      }
      coverFade.addCompletion { [weak self] _ in
        Task { @MainActor in
          guard let self = self, self.activeSession === session else { return }
          session.coverFadeFinished = true
          coverContainer.removeFromSuperview()
          session.coverContainer = nil
          session.coverImageView = nil
          session.coverFallbackSnapshot = nil
          self.tryHandoffOpen(session)
        }
      }
      session.addAnimator(coverFade)
      coverFade.startAnimation()
    }

    armOpenSafetyTimers(session)
  }

  private func armOpenSafetyTimers(_ session: ActiveTransitionSession) {
    // Slow-load safeguard: if `<Reader>` is still preparing past 450 ms, gently fade in
    // a subtle native spinner on the clean paper surface (never a frozen cover poster).
    session.schedule(after: Self.openSlowSpinnerDelay) { [weak self] in
      guard let self = self,
        self.activeSession === session,
        !session.readerReady,
        !session.handoffStarted,
        let paperCard = session.paperCard
      else {
        return
      }
      let spinner = UIActivityIndicatorView(style: .medium)
      spinner.color = Self.isDarkColor(session.paperColor)
        ? UIColor.white.withAlphaComponent(0.45)
        : UIColor.black.withAlphaComponent(0.35)
      spinner.center = CGPoint(x: paperCard.bounds.midX, y: paperCard.bounds.midY)
      spinner.autoresizingMask = [
        .flexibleLeftMargin,
        .flexibleRightMargin,
        .flexibleTopMargin,
        .flexibleBottomMargin,
      ]
      spinner.alpha = 0
      spinner.startAnimating()
      paperCard.addSubview(spinner)
      session.slowIndicator = spinner
      let showSpinner = UIViewPropertyAnimator(duration: 0.15, curve: .linear) {
        spinner.alpha = 1.0
      }
      session.addAnimator(showSpinner)
      showSpinner.startAnimation()
    }

    // Hard upper-bound timeout so a stalled load can never freeze the screen.
    session.schedule(after: Self.openHardTimeout) { [weak self] in
      guard let self = self, self.activeSession === session else { return }
      session.readerReady = true
      session.expandFinished = true
      session.coverFadeFinished = true
      self.tryHandoffOpen(session)
    }
  }

  private func handleUpdatePaperColor(_ dict: [String: Any]) {
    guard let session = activeSession, session.kind == .open else { return }
    let token = (dict["token"] as? NSNumber)?.intValue
    if let token = token, token != session.token { return }
    guard let raw = dict["paperColor"] as? String,
      let color = Self.parseCssColor(raw)
    else {
      return
    }
    session.paperColor = color
    guard let paperCard = session.paperCard else { return }
    let colorShift = UIViewPropertyAnimator(duration: 0.12, curve: .linear) {
      paperCard.backgroundColor = color
    }
    session.addAnimator(colorShift)
    colorShift.startAnimation()
  }

  private func handleOpenReady(_ dict: [String: Any]) {
    guard let session = activeSession, session.kind == .open else { return }
    let token = (dict["token"] as? NSNumber)?.intValue
    if let token = token, token != session.token { return }
    if let raw = dict["paperColor"] as? String,
      let color = Self.parseCssColor(raw),
      let paperCard = session.paperCard
    {
      session.paperColor = color
      paperCard.backgroundColor = color
    }
    session.readerReady = true
    tryHandoffOpen(session)
  }

  private func tryHandoffOpen(_ session: ActiveTransitionSession) {
    guard activeSession === session,
      !session.handoffStarted,
      session.expandFinished,
      session.coverFadeFinished,
      session.readerReady
    else {
      return
    }
    session.handoffStarted = true

    // Remove the shelf layers behind the opaque full-screen paper card before fading
    // the paper card out, revealing the already-painted reader text cleanly with zero ghosting.
    session.shelfBackdropView?.removeFromSuperview()
    session.shelfBackdropView = nil
    session.shelfSnapshotView?.removeFromSuperview()
    session.shelfSnapshotView = nil
    session.shelfDimView?.removeFromSuperview()
    session.shelfDimView = nil

    guard let paperCard = session.paperCard else {
      completeActiveSession()
      return
    }

    let fadeDuration = session.reducedMotion
      ? Self.reducedOpenFadeOutDuration
      : Self.openHandoffFadeDuration
    let handoff = UIViewPropertyAnimator(duration: fadeDuration, curve: .linear) {
      paperCard.alpha = 0
    }
    handoff.addCompletion { [weak self] _ in
      Task { @MainActor in
        guard let self = self, self.activeSession === session else { return }
        self.completeActiveSession()
      }
    }
    session.addAnimator(handoff)
    handoff.startAnimation()
  }

  // MARK: - Symmetric Close Flow

  private func handleStartClose(_ dict: [String: Any]) {
    guard let webview = webview,
      let rootView = coordinator?.rootViewController?.view ?? webview.superview
    else {
      return
    }

    if activeSession != nil {
      teardownActiveSession(wasCancelled: true)
    }

    let token = (dict["token"] as? NSNumber)?.intValue ?? 0
    let bookId = (dict["bookId"] as? String) ?? ""
    let paperColor = Self.parseCssColor((dict["paperColor"] as? String) ?? "") ?? .systemBackground
    let jsReduced = (dict["reducedMotion"] as? Bool) ?? false
    let reducedMotion = jsReduced || UIAccessibility.isReduceMotionEnabled
    let coverPath = dict["coverPath"] as? String
    let coverSrc = dict["coverSrc"] as? String
    let title = dict["title"] as? String
    let author = dict["author"] as? String

    closesStarted += 1
    lastReducedMotion = reducedMotion

    let session = ActiveTransitionSession(
      token: token,
      kind: .close,
      bookId: bookId,
      paperColor: paperColor,
      reducedMotion: reducedMotion
    )
    activeSession = session

    prepareHostView(in: rootView)
    let fullBounds = hostView.bounds
    let webviewOriginInHost = webview.convert(CGPoint.zero, to: hostView)

    let shelfDim = UIView(frame: fullBounds)
    shelfDim.backgroundColor = .black
    shelfDim.alpha = reducedMotion ? 0 : Self.shelfDimAlpha
    shelfDim.isUserInteractionEnabled = false
    hostView.addSubview(shelfDim)
    session.shelfDimView = shelfDim

    let paperCard = UIView(frame: fullBounds)
    paperCard.backgroundColor = paperColor
    paperCard.clipsToBounds = true
    paperCard.layer.cornerCurve = .continuous
    paperCard.layer.cornerRadius = 0
    paperCard.isUserInteractionEnabled = false

    // Prepare target cover underneath the live reader snapshot (starts hidden at alpha 0).
    if !reducedMotion {
      let coverContainer = UIView(frame: paperCard.bounds)
      coverContainer.autoresizingMask = [.flexibleWidth, .flexibleHeight]
      coverContainer.clipsToBounds = true
      coverContainer.alpha = 0
      coverContainer.isUserInteractionEnabled = false
      populateCloseCover(
        in: coverContainer,
        session: session,
        coverPath: coverPath,
        coverSrc: coverSrc,
        title: title,
        author: author
      )
      paperCard.addSubview(coverContainer)
      session.coverContainer = coverContainer
    }

    // Frame-0 snapshot of the live reading page on top of the paper card.
    if let readerSnap = webview.resizableSnapshotView(
      from: webview.bounds,
      afterScreenUpdates: false,
      withCapInsets: .zero
    ) {
      readerSnap.frame = CGRect(origin: webviewOriginInHost, size: webview.bounds.size)
      readerSnap.isUserInteractionEnabled = false
      paperCard.addSubview(readerSnap)
      session.readerSnapshotView = readerSnap
    }

    hostView.addSubview(paperCard)
    session.paperCard = paperCard

    // Freeze is mounted — let JS navigate back to the shelf and measure target cover rect.
    evaluateJS("window.__lanternBookTransition?.onCloseFrozen(\(token))")

    if reducedMotion {
      session.readerMelted = true
    } else if let readerSnap = session.readerSnapshotView {
      // Phase 1 of close: melt reading prose cleanly into the paper surface before shrinking.
      let melt = UIViewPropertyAnimator(duration: Self.closeReaderMeltDuration, curve: .easeOut) {
        readerSnap.alpha = 0
      }
      melt.addCompletion { [weak self] _ in
        Task { @MainActor in
          guard let self = self, self.activeSession === session else { return }
          readerSnap.removeFromSuperview()
          session.readerSnapshotView = nil
          session.readerMelted = true
          self.tryBeginCloseShrink(session)
        }
      }
      session.addAnimator(melt)
      melt.startAnimation()
    } else {
      session.readerMelted = true
    }

    // Fallback if JS route commit / target rect measurement takes too long.
    session.schedule(after: Self.closeCommitTimeout) { [weak self] in
      guard let self = self,
        self.activeSession === session,
        !session.closeCommitted
      else {
        return
      }
      session.closeCommitted = true
      session.closeTargetRect = nil
      self.tryBeginCloseShrink(session)
    }

    // Hard timeout guaranteeing the close overlay can never stick on screen.
    session.schedule(after: Self.closeHardTimeout) { [weak self] in
      guard let self = self, self.activeSession === session else { return }
      self.completeActiveSession()
    }
  }

  private func handleCommitClose(_ dict: [String: Any]) {
    guard let session = activeSession, session.kind == .close else { return }
    let token = (dict["token"] as? NSNumber)?.intValue
    if let token = token, token != session.token { return }
    guard !session.closeCommitted else { return }

    let webviewOriginInHost = webview?.convert(CGPoint.zero, to: hostView) ?? .zero
    let fullBounds = hostView.bounds
    let targetRect: CGRect? = Self.parseRect(dict["targetRect"]).flatMap { raw in
      let translated = CGRect(
        x: raw.origin.x + webviewOriginInHost.x,
        y: raw.origin.y + webviewOriginInHost.y,
        width: raw.size.width,
        height: raw.size.height
      )
      guard translated.width > 2, translated.height > 2,
        translated.intersects(fullBounds)
      else {
        return nil
      }
      return translated
    }

    session.closeTargetRect = targetRect
    session.closeTargetRadius = Self.clampCornerRadius(
      (dict["cornerRadius"] as? NSNumber)?.doubleValue ?? 8.0
    )

    // Backfill cover image if DOM supplied a better path after mounting Home.
    if !session.reducedMotion,
      session.coverImageView == nil,
      session.closeSnapshotCover == nil,
      let coverContainer = session.coverContainer
    {
      let coverPath = dict["coverPath"] as? String
      let coverSrc = dict["coverSrc"] as? String
      let title = dict["title"] as? String
      if let image = Self.loadCoverImage(coverPath: coverPath, coverSrc: coverSrc) {
        for sub in coverContainer.subviews { sub.removeFromSuperview() }
        let imageView = UIImageView(image: image)
        imageView.frame = coverContainer.bounds
        imageView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        imageView.contentMode = .scaleAspectFill
        imageView.clipsToBounds = true
        coverContainer.addSubview(imageView)
        session.coverImageView = imageView

        let spine = BookTransitionSpineView(frame: coverContainer.bounds)
        spine.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        coverContainer.addSubview(spine)
      } else if coverContainer.subviews.isEmpty {
        let fallbackCard = makeTypographicCoverView(
          frame: coverContainer.bounds,
          title: title,
          author: nil,
          paperColor: session.paperColor
        )
        coverContainer.addSubview(fallbackCard)
      }
    }

    session.closeCommitted = true
    tryBeginCloseShrink(session)
  }

  private func tryBeginCloseShrink(_ session: ActiveTransitionSession) {
    guard activeSession === session,
      !session.closeShrinkStarted,
      session.closeCommitted,
      session.readerMelted
    else {
      return
    }
    session.closeShrinkStarted = true

    guard let paperCard = session.paperCard else {
      completeActiveSession()
      return
    }

    if session.reducedMotion {
      let fadeOut = UIViewPropertyAnimator(
        duration: Self.reducedCloseFadeOutDuration,
        curve: .linear
      ) {
        paperCard.alpha = 0
        session.shelfDimView?.alpha = 0
      }
      fadeOut.addCompletion { [weak self] _ in
        Task { @MainActor in
          guard let self = self, self.activeSession === session else { return }
          self.completeActiveSession()
        }
      }
      session.addAnimator(fadeOut)
      fadeOut.startAnimation()
      return
    }

    if let targetRect = session.closeTargetRect {
      // Place hostView directly above WKWebView (below native Liquid Glass tab bar and
      // nav bar) during shrink so a bottom-row cover naturally tucks behind the floating
      // tab bar on landing with zero z-order pop when the overlay tears down.
      if let webview = webview, let superview = webview.superview {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        superview.insertSubview(hostView, aboveSubview: webview)
        CATransaction.commit()
      }

      // Position cached Retina cover snapshot (e.g. SVG shelf cover) at full-screen
      // uniform cover scale before shrinking so it lands pixel-for-pixel at targetRect.
      if let closeSnap = session.closeSnapshotCover {
        let fullBounds = hostView.bounds
        let uniformScale = max(
          fullBounds.width / max(1.0, targetRect.width),
          fullBounds.height / max(1.0, targetRect.height)
        )
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        closeSnap.transform = .identity
        closeSnap.bounds = CGRect(origin: .zero, size: targetRect.size)
        closeSnap.center = CGPoint(x: fullBounds.midX, y: fullBounds.midY)
        closeSnap.transform = CGAffineTransform(scaleX: uniformScale, y: uniformScale)
        CATransaction.commit()
      }

      // Phase 2 of symmetric close: spring shrink from full-bleed paper back to shelf cover slot.
      let spring = UISpringTimingParameters(dampingRatio: 1.0)
      let shrink = UIViewPropertyAnimator(
        duration: Self.closeShrinkDuration,
        timingParameters: spring
      )
      shrink.addAnimations {
        let targetBounds = CGRect(origin: .zero, size: targetRect.size)
        paperCard.frame = targetRect
        paperCard.layer.cornerRadius = session.closeTargetRadius
        if let coverContainer = session.coverContainer {
          coverContainer.frame = targetBounds
          for sub in coverContainer.subviews where sub !== session.closeSnapshotCover {
            sub.frame = targetBounds
          }
        }
        if let closeSnap = session.closeSnapshotCover {
          closeSnap.transform = .identity
          closeSnap.center = CGPoint(x: targetBounds.midX, y: targetBounds.midY)
        }
        session.shelfDimView?.alpha = 0
      }
      // Critically damped shrink from fullBounds to targetRect monotonically contains
      // targetRect at every frame with opaque paperCard, so reveal the DOM cover behind
      // paperCard ~120 ms before landing to give WebKit plenty of frames to repaint it
      // (eliminating any 1-frame empty-slot blink on teardown).
      session.schedule(after: Self.closeRevealEarlyOffset) { [weak self] in
        guard let self = self, self.activeSession === session else { return }
        self.evaluateJS("window.__lanternBookTransition?.onCloseRevealTarget(\(session.token))")
      }

      shrink.addCompletion { [weak self] _ in
        Task { @MainActor in
          guard let self = self, self.activeSession === session else { return }
          // Idempotent belt-and-suspenders reveal before removing the native overlay.
          self.evaluateJS("window.__lanternBookTransition?.onCloseRevealTarget(\(session.token))")
          session.schedule(after: Self.closeRevealSettleDelay) { [weak self] in
            guard let self = self, self.activeSession === session else { return }
            self.completeActiveSession()
          }
        }
      }
      session.addAnimator(shrink)
      shrink.startAnimation()

      // Mirror of open cover-melt: reveal crisp book cover during the second half of shrink.
      if let coverContainer = session.coverContainer {
        let revealCover = UIViewPropertyAnimator(
          duration: Self.closeCoverRevealDuration,
          curve: .easeOut
        ) {
          coverContainer.alpha = 1.0
        }
        session.addAnimator(revealCover)
        revealCover.startAnimation(afterDelay: Self.closeCoverRevealDelay)
      }
    } else {
      // Target cover scrolled off-screen or returned to non-shelf route: graceful shrink-fade.
      let graceful = UIViewPropertyAnimator(
        duration: Self.closeFallbackFadeDuration,
        curve: .easeOut
      ) {
        paperCard.transform = CGAffineTransform(
          scaleX: Self.fallbackScale,
          y: Self.fallbackScale
        )
        paperCard.alpha = 0
        session.shelfDimView?.alpha = 0
      }
      graceful.addCompletion { [weak self] _ in
        Task { @MainActor in
          guard let self = self, self.activeSession === session else { return }
          self.completeActiveSession()
        }
      }
      session.addAnimator(graceful)
      graceful.startAnimation()
    }
  }

  // MARK: - Lifecycle & Teardown

  private func prepareHostView(in rootView: UIView) {
    if hostView.superview !== rootView {
      hostView.removeFromSuperview()
      rootView.addSubview(hostView)
    }
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    hostView.frame = rootView.bounds
    rootView.bringSubviewToFront(hostView)
    for sub in hostView.subviews {
      sub.removeFromSuperview()
    }
    hostView.isHidden = false
    CATransaction.commit()
  }

  private func completeActiveSession() {
    guard let session = activeSession else { return }
    let token = session.token
    let kind = session.kind
    teardownActiveSession(wasCancelled: false)
    switch kind {
    case .open:
      opensCompleted += 1
      evaluateJS("window.__lanternBookTransition?.onOpenFinished(\(token))")
    case .close:
      closesCompleted += 1
      evaluateJS("window.__lanternBookTransition?.onCloseFinished(\(token))")
    }
  }

  private func teardownActiveSession(wasCancelled: Bool) {
    if let session = activeSession {
      if wasCancelled {
        switch session.kind {
        case .open: opensCancelled += 1
        case .close: closesCancelled += 1
        }
      }
      session.cancelAll()
      activeSession = nil
    }

    CATransaction.begin()
    CATransaction.setDisableActions(true)
    for sub in hostView.subviews {
      sub.removeFromSuperview()
    }
    hostView.isHidden = true
    CATransaction.commit()
  }

  // MARK: - Cover Helpers

  private func populateCloseCover(
    in container: UIView,
    session: ActiveTransitionSession,
    coverPath: String?,
    coverSrc: String?,
    title: String?,
    author: String?
  ) {
    // Prefer the exact Retina shelf snapshot captured on open (preserves SVG covers,
    // title bands, and typography pixel-for-pixel so landing on the shelf has zero pop).
    if let cachedSnap = cachedCoverSnapshots[session.bookId] {
      cachedSnap.removeFromSuperview()
      cachedSnap.transform = .identity
      cachedSnap.frame = container.bounds
      cachedSnap.isUserInteractionEnabled = false
      container.addSubview(cachedSnap)
      session.closeSnapshotCover = cachedSnap
      return
    }
    if let image = Self.loadCoverImage(coverPath: coverPath, coverSrc: coverSrc) {
      let imageView = UIImageView(image: image)
      imageView.frame = container.bounds
      imageView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
      imageView.contentMode = .scaleAspectFill
      imageView.clipsToBounds = true
      container.addSubview(imageView)
      session.coverImageView = imageView

      let spine = BookTransitionSpineView(frame: container.bounds)
      spine.autoresizingMask = [.flexibleWidth, .flexibleHeight]
      container.addSubview(spine)
    } else {
      let fallback = makeTypographicCoverView(
        frame: container.bounds,
        title: title,
        author: author,
        paperColor: session.paperColor
      )
      container.addSubview(fallback)
    }
  }

  private func makeTypographicCoverView(
    frame: CGRect,
    title: String?,
    author: String?,
    paperColor: UIColor
  ) -> UIView {
    let card = UIView(frame: frame)
    card.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    card.backgroundColor = coordinator?.surfaceColor ?? paperColor

    let label = UILabel()
    label.text = title?.isEmpty == false ? title : ""
    label.numberOfLines = 4
    label.textAlignment = .center
    label.lineBreakMode = .byTruncatingTail
    label.textColor = coordinator?.textPrimaryColor ?? .label
    label.translatesAutoresizingMaskIntoConstraints = false
    if let serif = UIFontDescriptor.preferredFontDescriptor(withTextStyle: .headline)
      .withDesign(.serif)
    {
      label.font = UIFont(descriptor: serif, size: 14)
    } else {
      label.font = UIFont.systemFont(ofSize: 14, weight: .semibold)
    }
    card.addSubview(label)

    if let author = author, !author.isEmpty {
      let authorLabel = UILabel()
      authorLabel.text = author
      authorLabel.numberOfLines = 2
      authorLabel.textAlignment = .center
      authorLabel.textColor = .secondaryLabel
      authorLabel.font = UIFont.systemFont(ofSize: 11, weight: .regular)
      authorLabel.translatesAutoresizingMaskIntoConstraints = false
      card.addSubview(authorLabel)
      NSLayoutConstraint.activate([
        authorLabel.topAnchor.constraint(equalTo: label.bottomAnchor, constant: 6),
        authorLabel.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 12),
        authorLabel.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -12),
      ])
    }

    NSLayoutConstraint.activate([
      label.centerXAnchor.constraint(equalTo: card.centerXAnchor),
      label.centerYAnchor.constraint(equalTo: card.centerYAnchor),
      label.leadingAnchor.constraint(greaterThanOrEqualTo: card.leadingAnchor, constant: 12),
      label.trailingAnchor.constraint(lessThanOrEqualTo: card.trailingAnchor, constant: -12),
    ])

    let spine = BookTransitionSpineView(frame: card.bounds)
    spine.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    card.addSubview(spine)
    return card
  }

  private static func loadCoverImage(coverPath: String?, coverSrc: String?) -> UIImage? {
    for candidate in [coverPath, coverSrc] {
      guard let raw = candidate?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
        continue
      }
      if raw.hasPrefix("data:image/"), let comma = raw.firstIndex(of: ",") {
        let encoded = String(raw[raw.index(after: comma)...])
        if let data = Data(base64Encoded: encoded, options: .ignoreUnknownCharacters),
          let image = UIImage(data: data)
        {
          return image
        }
        continue
      }
      let filePath: String
      if raw.hasPrefix("file://"), let url = URL(string: raw) {
        filePath = url.path
      } else if raw.hasPrefix("asset://") || raw.hasPrefix("http://asset.localhost/")
        || raw.hasPrefix("https://asset.localhost/")
      {
        if let url = URL(string: raw) {
          filePath = url.path
        } else {
          continue
        }
      } else if raw.hasPrefix("/") {
        filePath = raw
      } else {
        continue
      }
      if FileManager.default.fileExists(atPath: filePath) {
        if let image = UIImage(contentsOfFile: filePath) {
          return image
        }
        // Standard Ebooks and similar EPUBs ship SVG covers wrapping embedded data-URI raster art.
        if filePath.lowercased().hasSuffix(".svg"),
          let svgText = try? String(contentsOfFile: filePath, encoding: .utf8),
          let dataRange = svgText.range(of: "data:image/"),
          let base64Marker = svgText.range(of: "base64,", range: dataRange.upperBound..<svgText.endIndex),
          let endQuote = svgText[base64Marker.upperBound...].firstIndex(where: { $0 == "\"" || $0 == "'" })
        {
          let encoded = String(svgText[base64Marker.upperBound..<endQuote])
          if let data = Data(base64Encoded: encoded, options: .ignoreUnknownCharacters),
            let image = UIImage(data: data)
          {
            return image
          }
        }
      }
    }
    return nil
  }

  // MARK: - Diagnostics & Parsers

  private func publishInspectionSnapshot() {
    let payload: [String: Any] = [
      "isPhone": isPhone,
      "active": activeSession != nil,
      "hostHidden": hostView.isHidden,
      "hostSubviewCount": hostView.subviews.count,
      "opensStarted": opensStarted,
      "opensCompleted": opensCompleted,
      "opensCancelled": opensCancelled,
      "closesStarted": closesStarted,
      "closesCompleted": closesCompleted,
      "closesCancelled": closesCancelled,
      "lastReducedMotion": lastReducedMotion,
      "systemReduceMotion": UIAccessibility.isReduceMotionEnabled,
      "zeroGlass": true,
    ]
    guard let data = try? JSONSerialization.data(withJSONObject: payload),
      let json = String(data: data, encoding: .utf8)
    else {
      return
    }
    evaluateJS("window.__lanternBookTransitionStats = \(json)")
  }

  private func evaluateJS(_ script: String) {
    webview?.evaluateJavaScript(script, completionHandler: nil)
  }

  private static func clampCornerRadius(_ raw: Double) -> CGFloat {
    guard raw.isFinite else { return 8.0 }
    return CGFloat(max(0.0, min(Double(maxCornerRadius), raw)))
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
        .replacingOccurrences(of: "/", with: ",")
        .split(whereSeparator: { $0 == "," || $0 == " " })
        .map(String.init)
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

  private static func isDarkColor(_ color: UIColor) -> Bool {
    var r: CGFloat = 1
    var g: CGFloat = 1
    var b: CGFloat = 1
    var a: CGFloat = 1
    guard color.getRed(&r, green: &g, blue: &b, alpha: &a) else { return false }
    let luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b
    return luminance < 0.45
  }
}
