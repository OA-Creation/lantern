// Native iOS Liquid Glass fixed top navigation bar for `SettingsModal` (M2 N8).
//
// Features:
// - Zero-file-conflict N8 module discovered dynamically by
//   `NativeChromeCoordinator` via `NSClassFromString("NativeSettingsNavBarModule")`.
// - Mounts inside `coordinator.settingsNavBarContainer` with iOS 26
//   `UIScrollEdgeElementContainerInteraction` scroll-edge fusion and three-tier
//   `GlassSurface` fallback (Liquid Glass / systemChromeMaterial / opaque paper).
// - Dual title labels (`currentTitleLabel` / `previousTitleLabel`) bound directly
//   to N1's `DrawerGestureBridge("settingsSwipe")` for 120 Hz interactive title
//   crossfade + ±16pt translation and trailing `×` close-to-home crossfade, plus
//   whole-bar fade-out when swiping back from a `fromDrawer` first-level screen
//   to the Settings Desk.
//
// Native navigation-bar / WKWebView coordination inspired by `FolioReaderKit`
// (https://github.com/FolioReader/FolioReaderKit, BSD-3-Clause) and
// `readium/swift-toolkit` (https://github.com/readium/swift-toolkit, BSD-3-Clause).

import QuartzCore
import Tauri
import UIKit
import WebKit

struct SyncSettingsNavBarArgs: Decodable, Equatable {
  let visible: Bool
  let currentTitle: String
  let previousTitle: String?
  let showBack: Bool
  let showCloseToHome: Bool
  let previousShowCloseToHome: Bool?
  let isFromDrawerFirstLevel: Bool?
}

private struct SettingsNavActionEvent: Encodable {
  let action: String
}

/// Top overlay strip for `SettingsModal`: intercepts taps inside the bar height
/// (preventing accidental taps on settings rows scrolled behind the glass) while
/// everything below the bar passes straight through `settingsNavBarContainer`.
private final class SettingsNavBarHostView: UIView {
  var onLayoutChanged: (() -> Void)?

  override init(frame: CGRect) {
    super.init(frame: frame)
    backgroundColor = .clear
    isOpaque = false
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    onLayoutChanged?()
  }

  override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
    guard !isHidden, alpha > 0.01, layer.opacity > 0.01, isUserInteractionEnabled else {
      return nil
    }
    guard bounds.contains(point) else { return nil }
    if let hit = super.hitTest(point, with: event) {
      return hit
    }
    return self
  }
}

/// Soft vertical paper-fade backdrop behind the fixed Settings top bar on Tier A
/// (Liquid Glass) so scrolled form rows dissolve smoothly underneath the glass.
private final class SoftSettingsEdgeFadeBackdropView: UIView {
  private let gradientLayer = CAGradientLayer()

  override init(frame: CGRect) {
    super.init(frame: frame)
    isUserInteractionEnabled = false
    backgroundColor = .clear
    gradientLayer.startPoint = CGPoint(x: 0.5, y: 0.0)
    gradientLayer.endPoint = CGPoint(x: 0.5, y: 1.0)
    gradientLayer.locations = [0.0, 0.72, 1.0]
    layer.addSublayer(gradientLayer)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    gradientLayer.frame = bounds
    CATransaction.commit()
  }

  func updateTint(_ surfaceColor: UIColor) {
    let top = surfaceColor.withAlphaComponent(0.86).cgColor
    let mid = surfaceColor.withAlphaComponent(0.60).cgColor
    let bottom = surfaceColor.withAlphaComponent(0.0).cgColor
    gradientLayer.colors = [top, mid, bottom]
  }
}

@objc(NativeSettingsNavBarModule)
public final class NativeSettingsNavBarModule: NSObject, ChromeOverlayModule {
  public let moduleName: String = "NativeSettingsNavBarModule"

  private static let barRowHeight: CGFloat = 44.0
  private static let topRowVerticalPadding: CGFloat = 4.0
  private static let buttonSize: CGFloat = 44.0
  private static let buttonSpacing: CGFloat = 8.0
  private static let edgeFadeOverflow: CGFloat = 14.0
  private static let titleShiftPt: CGFloat = 16.0
  private static let tapTransitionDuration: CFTimeInterval = 0.22
  private static let tapAnimKeyPrefix = "lantern.settings.nav.tap"

  private weak var coordinator: NativeChromeCoordinator?

  private var barHostView: SettingsNavBarHostView?
  private var backdropView: UIView?
  private var tierAFadeView: SoftSettingsEdgeFadeBackdropView?
  private var legacyBlurView: UIVisualEffectView?
  private var legacyHairlineView: UIView?

  private var rowView: UIView?
  private var leadingGlassView: UIVisualEffectView?
  private var trailingGlassView: UIVisualEffectView?
  private var backButton: UIButton?
  private var closeButton: UIButton?

  private var titleClipView: UIView?
  private var currentTitleLabel: UILabel?
  private var previousTitleLabel: UILabel?
  private var transitionTitleLabel: UILabel?

  private var currentArgs: SyncSettingsNavBarArgs?

  // Stored type-erased to keep deployment target at iOS 15.0.
  private var scrollEdgeInteraction: AnyObject?

  public required override init() {
    super.init()
  }

  // MARK: - ChromeOverlayModule

  public func attach(to coordinator: NativeChromeCoordinator) {
    runOnMainActor {
      self.attachOnMain(to: coordinator)
    }
  }

  public func chromeModeDidChange(_ mode: String, animated: Bool) {
    runOnMainActor {
      self.handleChromeModeChange(mode, animated: animated)
    }
  }

  public func themeDidChange(
    scheme: String,
    accentHex: String,
    surfaceHex: String,
    textPrimaryHex: String
  ) {
    runOnMainActor {
      self.refreshAppearance()
    }
  }

  public func overlaySuppressionDidChange(
    top: Bool,
    bottom: Bool,
    tabs: Bool,
    reason: String?
  ) {
    runOnMainActor {
      self.applyEffectiveVisibility(animated: false)
      self.coordinator?.safeAreaBridge.publishMetrics()
    }
  }

  public func sizeClassDidChange(_ sizeClass: String) {
    runOnMainActor {
      self.applyEffectiveVisibility(animated: false)
      self.layoutBarIfNeeded()
      self.coordinator?.safeAreaBridge.publishMetrics()
    }
  }

  public func reduceTransparencyDidChange(_ reduced: Bool) {
    runOnMainActor {
      self.refreshAppearance()
      self.rebuildButtonConfigurations()
    }
  }

  // MARK: - Command Application

  @MainActor
  func apply(_ args: SyncSettingsNavBarArgs) {
    let previous = currentArgs
    currentArgs = args

    guard let coordinator = coordinator else { return }

    let wasVisible = previous?.visible ?? false
    let prevTitleOpacity = Double(
      previousTitleLabel?.layer.presentation()?.opacity ?? previousTitleLabel?.layer.opacity ?? 0
    )
    let currTitleOpacity = Double(
      currentTitleLabel?.layer.presentation()?.opacity ?? currentTitleLabel?.layer.opacity ?? 1
    )
    let settledFromSwipe =
      previousTitleLabel?.text == args.currentTitle
      && prevTitleOpacity > 0.65
      && currTitleOpacity < 0.35

    let titleChanged = previous != nil && previous?.currentTitle != args.currentTitle
    let isTapPush =
      wasVisible
      && args.visible
      && titleChanged
      && !settledFromSwipe
      && args.previousTitle == previous?.currentTitle
    let isTapPop =
      wasVisible
      && args.visible
      && titleChanged
      && !settledFromSwipe
      && previous?.previousTitle == args.currentTitle

    // Sync gesture bridge target flags before resetting layers so any follow-up
    // swipe immediately reads the new level metadata.
    let targets = coordinator.gestureBridge.settingsTargets
    targets.showCloseOnCurrent = args.showCloseToHome
    targets.showCloseOnPrevious = args.previousShowCloseToHome ?? false
    targets.isFromDrawerFirstLevel = args.isFromDrawerFirstLevel ?? false

    let outgoingTitle = previous?.currentTitle ?? ""

    // When hiding the bar, hide `barHostView` atomically BEFORE clearing
    // swipe/tap animations so a faded-out drawer bar never flashes back to
    // opacity 1.0 for a frame while the hide transition commits.
    CATransaction.begin()
    CATransaction.setDisableActions(true)

    if !args.visible {
      barHostView?.isHidden = true
    }

    cancelTapTitleAnimations()
    clearSwipeAnimations()

    if args.visible && !wasVisible {
      barHostView?.layer.opacity = 1.0
      barHostView?.isUserInteractionEnabled = true
    } else if args.visible && !(args.isFromDrawerFirstLevel ?? false) {
      barHostView?.layer.opacity = 1.0
      barHostView?.isUserInteractionEnabled = true
    } else if args.visible && settledFromSwipe {
      barHostView?.layer.opacity = 1.0
      barHostView?.isUserInteractionEnabled = true
    } else if !args.visible {
      barHostView?.layer.opacity = 1.0
      barHostView?.isUserInteractionEnabled = false
    }

    leadingGlassView?.isHidden = !args.showBack
    backButton?.isEnabled = args.showBack

    // Only keep `trailingGlassView` unhidden when the current or previous level
    // shows the `×` button: on iOS 26 `UIGlassContainerEffect` still paints a
    // faint glass ring at `layer.opacity == 0` if `isHidden == false`.
    let keepCloseMountedForCrossfade =
      args.showCloseToHome || (args.previousShowCloseToHome ?? false)
    trailingGlassView?.isHidden = !keepCloseMountedForCrossfade
    trailingGlassView?.layer.opacity = args.showCloseToHome ? 1.0 : 0.0
    trailingGlassView?.isUserInteractionEnabled = args.showCloseToHome
    closeButton?.isEnabled = args.showCloseToHome

    currentTitleLabel?.text = args.currentTitle
    currentTitleLabel?.layer.opacity = 1.0
    currentTitleLabel?.layer.transform = CATransform3DIdentity

    previousTitleLabel?.text = args.previousTitle ?? ""
    previousTitleLabel?.layer.opacity = 0.0
    previousTitleLabel?.layer.transform = CATransform3DMakeTranslation(-Self.titleShiftPt, 0, 0)

    transitionTitleLabel?.text = ""
    transitionTitleLabel?.layer.opacity = 0.0
    transitionTitleLabel?.layer.transform = CATransform3DIdentity

    CATransaction.commit()

    if (isTapPush || isTapPop) && !UIAccessibility.isReduceMotionEnabled {
      animateTapTitleTransition(outgoingTitle: outgoingTitle, isPush: isTapPush)
    }

    applyEffectiveVisibility(animated: false)
    layoutBarIfNeeded()
    coordinator.safeAreaBridge.publishMetrics()
  }

  // MARK: - Main-Actor Setup & Layout

  @MainActor
  private func attachOnMain(to coordinator: NativeChromeCoordinator) {
    self.coordinator = coordinator

    let container = coordinator.settingsNavBarContainer
    let host = SettingsNavBarHostView(frame: .zero)
    host.isHidden = true
    host.accessibilityIdentifier = "lantern.settings.nav.bar"
    host.onLayoutChanged = { [weak self] in
      self?.coordinator?.safeAreaBridge.publishMetrics()
    }

    let backdrop = UIView(frame: .zero)
    backdrop.isUserInteractionEnabled = false

    let fade = SoftSettingsEdgeFadeBackdropView(frame: .zero)
    backdrop.addSubview(fade)

    let blur = GlassSurface.makeEffectView(
      style: .regular,
      interactive: false,
      cornerRadius: 0,
      surfaceColor: coordinator.surfaceColor
    )
    blur.isUserInteractionEnabled = false
    backdrop.addSubview(blur)

    let hairline = UIView(frame: .zero)
    hairline.isUserInteractionEnabled = false
    hairline.backgroundColor = .separator
    backdrop.addSubview(hairline)

    host.addSubview(backdrop)

    let row = UIView(frame: .zero)
    row.backgroundColor = .clear
    host.addSubview(row)

    let leadingGlass = GlassSurface.makeContainerView(spacing: Self.buttonSpacing)
    let trailingGlass = GlassSurface.makeContainerView(spacing: Self.buttonSpacing)

    let backBtn = makeCircleButton(
      sfSymbol: "chevron.left",
      pointSize: 17,
      accessibilityId: "lantern.settings.nav.back",
      accessibilityLabel: Self.localizedLabel(zh: "返回", en: "Back")
    ) { [weak self] in
      self?.emitSettingsNavAction("back")
    }
    backBtn.translatesAutoresizingMaskIntoConstraints = false
    leadingGlass.contentView.addSubview(backBtn)
    NSLayoutConstraint.activate([
      backBtn.topAnchor.constraint(equalTo: leadingGlass.contentView.topAnchor),
      backBtn.bottomAnchor.constraint(equalTo: leadingGlass.contentView.bottomAnchor),
      backBtn.leadingAnchor.constraint(equalTo: leadingGlass.contentView.leadingAnchor),
      backBtn.trailingAnchor.constraint(equalTo: leadingGlass.contentView.trailingAnchor),
    ])

    let closeBtn = makeCircleButton(
      sfSymbol: "xmark",
      pointSize: 16,
      accessibilityId: "lantern.settings.nav.closeToHome",
      accessibilityLabel: Self.localizedLabel(zh: "关闭", en: "Close")
    ) { [weak self] in
      self?.emitSettingsNavAction("closeToHome")
    }
    closeBtn.translatesAutoresizingMaskIntoConstraints = false
    trailingGlass.contentView.addSubview(closeBtn)
    NSLayoutConstraint.activate([
      closeBtn.topAnchor.constraint(equalTo: trailingGlass.contentView.topAnchor),
      closeBtn.bottomAnchor.constraint(equalTo: trailingGlass.contentView.bottomAnchor),
      closeBtn.leadingAnchor.constraint(equalTo: trailingGlass.contentView.leadingAnchor),
      closeBtn.trailingAnchor.constraint(equalTo: trailingGlass.contentView.trailingAnchor),
    ])
    trailingGlass.isHidden = true
    trailingGlass.layer.opacity = 0.0
    trailingGlass.isUserInteractionEnabled = false

    let titleClip = UIView(frame: .zero)
    titleClip.backgroundColor = .clear
    titleClip.clipsToBounds = false
    titleClip.isUserInteractionEnabled = false

    let currentLabel = makeTitleLabel(accessibilityId: "lantern.settings.nav.title", accessible: true)
    let previousLabel = makeTitleLabel(accessibilityId: "lantern.settings.nav.previousTitle", accessible: false)
    previousLabel.layer.opacity = 0.0
    previousLabel.layer.transform = CATransform3DMakeTranslation(-Self.titleShiftPt, 0, 0)

    let transitionLabel = makeTitleLabel(accessibilityId: nil, accessible: false)
    transitionLabel.layer.opacity = 0.0

    titleClip.addSubview(previousLabel)
    titleClip.addSubview(transitionLabel)
    titleClip.addSubview(currentLabel)

    row.addSubview(titleClip)
    row.addSubview(leadingGlass)
    row.addSubview(trailingGlass)

    container.addSubview(host)

    self.barHostView = host
    self.backdropView = backdrop
    self.tierAFadeView = fade
    self.legacyBlurView = blur
    self.legacyHairlineView = hairline
    self.rowView = row
    self.leadingGlassView = leadingGlass
    self.trailingGlassView = trailingGlass
    self.backButton = backBtn
    self.closeButton = closeBtn
    self.titleClipView = titleClip
    self.currentTitleLabel = currentLabel
    self.previousTitleLabel = previousLabel
    self.transitionTitleLabel = transitionLabel

    // Register views with N1's 120 Hz `DrawerGestureBridge("settingsSwipe")`.
    let targets = coordinator.gestureBridge.settingsTargets
    targets.containerView = host
    targets.currentTitleView = currentLabel
    targets.previousTitleView = previousLabel
    targets.closeButtonView = trailingGlass

    container.onLayoutMetricsChanged = { [weak self] in
      self?.layoutBarIfNeeded()
      self?.coordinator?.safeAreaBridge.publishMetrics()
    }

    installScrollEdgeInteraction(on: host, webview: coordinator.webview)

    coordinator.settingsTopBarClearanceProvider = { [weak self] rootView in
      self?.measuredClearance(in: rootView) ?? 0
    }
    coordinator.settingsNavBarSnapshotProvider = { [weak self] rootView in
      self?.barSnapshot(in: rootView) ?? .hidden
    }

    refreshAppearance()
    layoutBarIfNeeded()
  }

  @MainActor
  private func installScrollEdgeInteraction(on host: UIView, webview: WKWebView?) {
    #if compiler(>=6.2)
      if #available(iOS 26.0, *) {
        let interaction = UIScrollEdgeElementContainerInteraction()
        interaction.edge = .top
        interaction.scrollView = nil
        host.addInteraction(interaction)
        self.scrollEdgeInteraction = interaction
      }
    #endif
  }

  @MainActor
  private func updateScrollEdgeEffectState() {
    guard let coordinator = coordinator else { return }
    let active = isEffectivelyVisible && !coordinator.suppressedTop && !coordinator.isReaderMode
    #if compiler(>=6.2)
      if #available(iOS 26.0, *) {
        let scrollView = coordinator.webview?.scrollView
        if let interaction = scrollEdgeInteraction as? UIScrollEdgeElementContainerInteraction {
          interaction.scrollView = active ? scrollView : nil
        }
        // Only own `scrollView.topEdgeEffect` while in `"settings"` or `"reader"`
        // mode so we never stomp `NativeNavBarModule`'s edge effect when returning
        // to `"home"`, `"details"`, or `"flashcards"`.
        if let scrollView = scrollView {
          if coordinator.isReaderMode {
            scrollView.topEdgeEffect.isHidden = true
          } else if coordinator.chromeMode == "settings" {
            scrollView.topEdgeEffect.style = .soft
            scrollView.topEdgeEffect.isHidden = !active
          }
        }
      }
    #endif
  }

  @MainActor
  private func handleChromeModeChange(_ mode: String, animated: Bool) {
    guard let coordinator = coordinator else { return }
    if mode != "settings" {
      cancelTapTitleAnimations()
      clearSwipeAnimations()
      barHostView?.isHidden = true
      barHostView?.layer.opacity = 1.0
      barHostView?.isUserInteractionEnabled = true
      updateScrollEdgeEffectState()
      return
    }
    applyEffectiveVisibility(animated: animated)
    layoutBarIfNeeded()
  }

  @MainActor
  private var isEffectivelyVisible: Bool {
    guard let coordinator = coordinator, let args = currentArgs else { return false }
    if coordinator.isReaderMode || coordinator.chromeMode != "settings" {
      return false
    }
    if coordinator.suppressedTop {
      return false
    }
    return args.visible
  }

  @MainActor
  private func applyEffectiveVisibility(animated: Bool) {
    guard let host = barHostView else { return }
    let visible = isEffectivelyVisible
    if animated && visible != !host.isHidden {
      if visible {
        host.isHidden = false
        host.alpha = 0
        UIView.animate(
          withDuration: 0.18,
          delay: 0,
          options: [.beginFromCurrentState, .allowUserInteraction]
        ) {
          host.alpha = 1
        }
      } else {
        UIView.animate(
          withDuration: 0.16,
          delay: 0,
          options: [.beginFromCurrentState, .allowUserInteraction],
          animations: { host.alpha = 0 },
          completion: { _ in
            if !self.isEffectivelyVisible {
              host.isHidden = true
              host.alpha = 1
            }
          }
        )
      }
    } else {
      host.isHidden = !visible
      if !visible {
        host.alpha = 1
      }
    }
    updateScrollEdgeEffectState()
  }

  @MainActor
  private func layoutBarIfNeeded() {
    guard let coordinator = coordinator, let host = barHostView else { return }
    let containerBounds = coordinator.settingsNavBarContainer.bounds
    guard containerBounds.width > 0 else { return }

    let rootInsets =
      coordinator.rootViewController?.view.safeAreaInsets
      ?? coordinator.settingsNavBarContainer.safeAreaInsets
    let safeTop = rootInsets.top
    let safeLeft = rootInsets.left
    let safeRight = rootInsets.right
    let horizontalInset: CGFloat = 16.0

    let barHeight = safeTop + Self.barRowHeight + Self.topRowVerticalPadding * 2
    let targetHostFrame = CGRect(x: 0, y: 0, width: containerBounds.width, height: barHeight)
    if host.frame != targetHostFrame {
      host.frame = targetHostFrame
    }

    let isTierA = GlassSurface.currentTier() == .tierA
    let backdropExtra = isTierA ? Self.edgeFadeOverflow : 0
    let backdropFrame = CGRect(x: 0, y: 0, width: host.bounds.width, height: barHeight + backdropExtra)
    backdropView?.frame = backdropFrame
    tierAFadeView?.frame = backdropFrame
    legacyBlurView?.frame = CGRect(x: 0, y: 0, width: host.bounds.width, height: barHeight)
    let scale = max(1.0, host.window?.screen.scale ?? UIScreen.main.scale)
    legacyHairlineView?.frame = CGRect(
      x: 0,
      y: barHeight - (1.0 / scale),
      width: host.bounds.width,
      height: 1.0 / scale
    )

    let rowY = safeTop + Self.topRowVerticalPadding
    rowView?.frame = CGRect(x: 0, y: rowY, width: host.bounds.width, height: Self.barRowHeight)

    let leftEdge = safeLeft + horizontalInset
    let rightEdge = host.bounds.width - safeRight - horizontalInset
    let buttonY = (Self.barRowHeight - Self.buttonSize) * 0.5

    leadingGlassView?.frame = CGRect(
      x: leftEdge,
      y: buttonY,
      width: Self.buttonSize,
      height: Self.buttonSize
    )
    trailingGlassView?.frame = CGRect(
      x: rightEdge - Self.buttonSize,
      y: buttonY,
      width: Self.buttonSize,
      height: Self.buttonSize
    )

    // Symmetric title frame between the 44pt leading & trailing glass circles so
    // the centered title stays balanced across every stack depth.
    let sideSlot = max(safeLeft, safeRight) + horizontalInset + Self.buttonSize + 10.0
    let titleWidth = max(0, host.bounds.width - sideSlot * 2)
    let clipFrame = CGRect(
      x: (host.bounds.width - titleWidth) * 0.5,
      y: 0,
      width: titleWidth,
      height: Self.barRowHeight
    )
    titleClipView?.frame = clipFrame
    let labelBounds = CGRect(x: 0, y: 0, width: clipFrame.width, height: clipFrame.height)

    for label in [currentTitleLabel, previousTitleLabel, transitionTitleLabel].compactMap({ $0 }) {
      let savedTransform = label.layer.transform
      label.layer.transform = CATransform3DIdentity
      label.frame = labelBounds
      label.layer.transform = savedTransform
    }
  }

  @MainActor
  private func refreshAppearance() {
    guard let coordinator = coordinator else { return }
    let tier = GlassSurface.currentTier()

    tierAFadeView?.updateTint(coordinator.surfaceColor)
    tierAFadeView?.isHidden = (tier != .tierA)

    if let blur = legacyBlurView {
      if tier == .tierA {
        blur.isHidden = true
      } else {
        blur.isHidden = false
        GlassSurface.applyEffect(
          to: blur,
          style: .regular,
          interactive: false,
          surfaceColor: coordinator.surfaceColor
        )
      }
    }
    legacyHairlineView?.isHidden = (tier == .tierA)

    if let leadingGlass = leadingGlassView {
      GlassSurface.applyContainerEffect(to: leadingGlass, spacing: Self.buttonSpacing)
    }
    if let trailingGlass = trailingGlassView {
      GlassSurface.applyContainerEffect(to: trailingGlass, spacing: Self.buttonSpacing)
    }

    let primaryColor = coordinator.textPrimaryColor
    currentTitleLabel?.textColor = primaryColor
    previousTitleLabel?.textColor = primaryColor
    transitionTitleLabel?.textColor = primaryColor

    syncWebViewBackdropColor(coordinator: coordinator)
    rebuildButtonConfigurations()
  }

  /// Keeps the WKWebView, its scrollView, under-page backdrop, and root view
  /// painted in the active theme's opaque paper colour rather than default
  /// transparent/black so cold-start WebKit layer commits never expose a
  /// black frame behind the Settings transition.
  @MainActor
  private func syncWebViewBackdropColor(coordinator: NativeChromeCoordinator) {
    let fallbackHex = coordinator.themeScheme == "dark" ? "#141210" : "#f0eadd"
    let paperColor =
      GlassSurface.color(fromHex: fallbackHex)
      ?? coordinator.surfaceColor
    if let webview = coordinator.webview {
      webview.backgroundColor = paperColor
      webview.scrollView.backgroundColor = paperColor
      if #available(iOS 15.0, *) {
        webview.underPageBackgroundColor = paperColor
      }
    }
    coordinator.rootViewController?.view.backgroundColor = paperColor
  }

  @MainActor
  private func rebuildButtonConfigurations() {
    let fg = coordinator?.textPrimaryColor ?? .label
    if let backBtn = backButton {
      backBtn.configuration = makeButtonConfig(sfSymbol: "chevron.left", pointSize: 17, foreground: fg)
    }
    if let closeBtn = closeButton {
      closeBtn.configuration = makeButtonConfig(sfSymbol: "xmark", pointSize: 16, foreground: fg)
    }
  }

  // MARK: - Tap-Driven Title Crossfade

  @MainActor
  private func animateTapTitleTransition(outgoingTitle: String, isPush: Bool) {
    guard let currentLabel = currentTitleLabel, let transitionLabel = transitionTitleLabel else {
      return
    }
    let shift = isPush ? Self.titleShiftPt : -Self.titleShiftPt
    let timing = CAMediaTimingFunction(controlPoints: 0.22, 1.0, 0.36, 1.0)

    transitionLabel.text = outgoingTitle
    transitionLabel.layer.opacity = 0.0
    transitionLabel.layer.transform = CATransform3DMakeTranslation(-shift, 0, 0)

    let outOpacity = CABasicAnimation(keyPath: "opacity")
    outOpacity.fromValue = 1.0
    outOpacity.toValue = 0.0
    outOpacity.duration = Self.tapTransitionDuration
    outOpacity.timingFunction = timing

    let outTx = CABasicAnimation(keyPath: "transform.translation.x")
    outTx.fromValue = 0.0
    outTx.toValue = Double(-shift)
    outTx.duration = Self.tapTransitionDuration
    outTx.timingFunction = timing

    transitionLabel.layer.add(outOpacity, forKey: Self.tapAnimKeyPrefix + ".out.op")
    transitionLabel.layer.add(outTx, forKey: Self.tapAnimKeyPrefix + ".out.tx")

    let inOpacity = CABasicAnimation(keyPath: "opacity")
    inOpacity.fromValue = 0.0
    inOpacity.toValue = 1.0
    inOpacity.duration = Self.tapTransitionDuration
    inOpacity.timingFunction = timing

    let inTx = CABasicAnimation(keyPath: "transform.translation.x")
    inTx.fromValue = Double(shift)
    inTx.toValue = 0.0
    inTx.duration = Self.tapTransitionDuration
    inTx.timingFunction = timing

    currentLabel.layer.add(inOpacity, forKey: Self.tapAnimKeyPrefix + ".in.op")
    currentLabel.layer.add(inTx, forKey: Self.tapAnimKeyPrefix + ".in.tx")
  }

  @MainActor
  private func cancelTapTitleAnimations() {
    let layers = [
      currentTitleLabel?.layer,
      transitionTitleLabel?.layer,
    ].compactMap { $0 }
    for layer in layers {
      for key in layer.animationKeys() ?? [] where key.hasPrefix(Self.tapAnimKeyPrefix) {
        layer.removeAnimation(forKey: key)
      }
    }
  }

  @MainActor
  private func clearSwipeAnimations() {
    let prefix = "lantern.spring.settingsSwipe"
    let layers = [
      barHostView?.layer,
      currentTitleLabel?.layer,
      previousTitleLabel?.layer,
      trailingGlassView?.layer,
    ].compactMap { $0 }
    for layer in layers {
      for key in layer.animationKeys() ?? [] where key.hasPrefix(prefix) {
        layer.removeAnimation(forKey: key)
      }
    }
  }

  // MARK: - Subview Factories & Action Events

  @MainActor
  private func makeTitleLabel(accessibilityId: String?, accessible: Bool) -> UILabel {
    let label = UILabel()
    label.font = UIFont.systemFont(ofSize: 16, weight: .semibold)
    label.textColor = coordinator?.textPrimaryColor ?? .label
    label.textAlignment = .center
    label.lineBreakMode = .byTruncatingTail
    label.isUserInteractionEnabled = false
    label.isAccessibilityElement = accessible
    if accessible {
      label.accessibilityTraits = .header
    }
    label.accessibilityIdentifier = accessibilityId
    return label
  }

  @MainActor
  private func makeButtonConfig(
    sfSymbol: String,
    pointSize: CGFloat,
    foreground: UIColor
  ) -> UIButton.Configuration {
    var config = GlassSurface.buttonConfiguration(
      prominent: false,
      accentColor: coordinator?.accentColor
    )
    config.cornerStyle = .capsule
    let symbolConfig = UIImage.SymbolConfiguration(pointSize: pointSize, weight: .medium)
    config.image = UIImage(systemName: sfSymbol, withConfiguration: symbolConfig)
    config.contentInsets = .zero
    config.baseForegroundColor = foreground
    return config
  }

  @MainActor
  private func makeCircleButton(
    sfSymbol: String,
    pointSize: CGFloat,
    accessibilityId: String,
    accessibilityLabel: String,
    onTap: @escaping () -> Void
  ) -> UIButton {
    let config = makeButtonConfig(
      sfSymbol: sfSymbol,
      pointSize: pointSize,
      foreground: coordinator?.textPrimaryColor ?? .label
    )
    let button = UIButton(configuration: config, primaryAction: nil)
    button.accessibilityIdentifier = accessibilityId
    button.accessibilityLabel = accessibilityLabel
    button.addAction(
      UIAction { _ in
        onTap()
      },
      for: .touchUpInside
    )
    return button
  }

  @MainActor
  private func emitSettingsNavAction(_ action: String) {
    let generator = UIImpactFeedbackGenerator(style: .light)
    generator.impactOccurred()
    guard let plugin = coordinator?.plugin else { return }
    do {
      try plugin.trigger("settingsNavAction", data: SettingsNavActionEvent(action: action))
    } catch {
      // Non-fatal: JS listeners may not be attached yet.
    }
  }

  // MARK: - Clearances & Inspection

  @MainActor
  private func measuredClearance(in rootView: UIView) -> CGFloat {
    guard isEffectivelyVisible, let host = barHostView, !host.isHidden else {
      return 0
    }
    let frameInRoot = host.convert(host.bounds, to: rootView)
    guard !frameInRoot.isEmpty, frameInRoot.height > 0 else { return 0 }
    return max(0, frameInRoot.maxY)
  }

  @MainActor
  private func barSnapshot(in rootView: UIView) -> NativeChromeBarSnapshot {
    guard let coordinator = coordinator, let host = barHostView else { return .hidden }
    let containerOpacity = Double(
      coordinator.settingsNavBarContainer.layer.presentation()?.opacity
        ?? coordinator.settingsNavBarContainer.layer.opacity
    )
    let hostOpacity = Double(host.layer.presentation()?.opacity ?? host.layer.opacity)
    let effectiveAlpha = hostOpacity * containerOpacity
    let visible =
      isEffectivelyVisible
      && !coordinator.settingsNavBarContainer.isHidden
      && !host.isHidden
      && effectiveAlpha > 0.01
    let frame = host.convert(host.bounds, to: rootView)
    return NativeChromeBarSnapshot(
      visible: visible,
      alpha: visible ? effectiveAlpha : 0.0,
      height: visible ? Double(frame.height) : 0.0,
      frame: NativeChromeRect(
        x: Double(frame.origin.x),
        y: Double(frame.origin.y),
        width: Double(frame.size.width),
        height: Double(frame.size.height)
      )
    )
  }

  private static func localizedLabel(zh: String, en: String) -> String {
    let preferred = Bundle.main.preferredLocalizations.first ?? Locale.preferredLanguages.first ?? "en"
    return preferred.lowercased().hasPrefix("zh") ? zh : en
  }

  private func runOnMainActor(_ work: @escaping @MainActor () -> Void) {
    if Thread.isMainThread {
      MainActor.assumeIsolated(work)
    } else {
      DispatchQueue.main.async {
        MainActor.assumeIsolated(work)
      }
    }
  }
}

extension LanternIOSPlugin {
  @objc public func syncSettingsNavBar(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SyncSettingsNavBarArgs.self)
    DispatchQueue.main.async { [weak self] in
      MainActor.assumeIsolated {
        guard let self = self else {
          invoke.resolve()
          return
        }
        if let module = self.coordinator.module(named: "NativeSettingsNavBarModule")
          as? NativeSettingsNavBarModule
        {
          module.apply(args)
        }
        invoke.resolve()
      }
    }
  }
}
