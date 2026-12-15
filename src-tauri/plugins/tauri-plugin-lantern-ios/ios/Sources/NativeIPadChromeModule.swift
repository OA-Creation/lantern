// Native iPadOS 26 regular-width top floating chrome & accessory capsule module (M2 N9).
//
// Coordinates iPadOS 26's top-centered floating Liquid Glass `UITabBar`
// (`LanternTabBarController.mode = .tabBar`, 5 workspaces + `UISearchTab`) with
// a right-aligned `UIGlassContainerEffect` accessory capsule (sync status, `+`
// import, optional shelf `…` `UIMenu`, and serif avatar -> Settings).
//
// Zero-file-conflict M2 N9 module:
// - Discovered dynamically by `NativeChromeCoordinator` via
//   `NSClassFromString("NativeIPadChromeModule")`.
// - Mounts inside `coordinator.ipadAccessoryContainer` (`PassthroughOverlayView`).
// - Extends `LanternIOSPlugin` with `syncIpadChrome`.
// - Enforces `/reader/*` zero-glass redline and flicker-free Split View / Stage
//   Manager `.regular <-> .compact` transitions.
//
// iPadOS `.tabBar` mode & glass container patterns inspired by:
// - `callstack/react-native-bottom-tabs` (https://github.com/callstack/react-native-bottom-tabs, MIT)
// - `tauri-plugin-liquid-glass` (https://github.com/hkandala/tauri-plugin-liquid-glass, MIT)

import QuartzCore
import Tauri
import UIKit
import WebKit

struct IPadMenuNodeArgs: Decodable, Equatable {
  let id: String
  let title: String
  let subtitle: String?
  let sfSymbol: String?
  let destructive: Bool?
  let checked: Bool?
  let disabled: Bool?
  let inline: Bool?
  let children: [IPadMenuNodeArgs]?
}

struct SyncIpadChromeArgs: Decodable, Equatable {
  let visible: Bool
  let syncState: String
  let showSync: Bool
  let avatarInitials: String
  let sortViewMenu: [IPadMenuNodeArgs]?
  let showImport: Bool
}

private struct IPadNavActionEvent: Encodable {
  let actionId: String
  let menuItemId: String?
}

/// Passthrough host view for the top-right iPad accessory capsule.
/// Captures hits only inside interactive controls; empty pixels pass through to
/// `LanternTabBarController` and `WKWebView`.
private final class IPadAccessoryHostView: UIView {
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
    guard !isHidden, alpha > 0.01, isUserInteractionEnabled else { return nil }
    guard bounds.contains(point) else { return nil }
    guard let hit = super.hitTest(point, with: event) else { return nil }
    var cursor: UIView? = hit
    while let node = cursor, node !== self {
      if node is UIControl {
        return hit
      }
      cursor = node.superview
    }
    return nil
  }
}

@objc(NativeIPadChromeModule)
public final class NativeIPadChromeModule: NSObject, ChromeOverlayModule {
  public let moduleName: String = "NativeIPadChromeModule"

  private static let buttonSize: CGFloat = 44.0
  private static let buttonSpacing: CGFloat = 8.0
  private static let trailingEdgeInset: CGFloat = 20.0
  private static let fallbackTopOffset: CGFloat = 4.0
  private static let syncSpinAnimationKey = "lantern.ipad.sync.spin"

  private weak var coordinator: NativeChromeCoordinator?

  private var hostView: IPadAccessoryHostView?
  private var glassContainerView: UIVisualEffectView?
  private var buttonStack: UIStackView?
  private var currentArgs: SyncIpadChromeArgs?
  private var renderedArgs: SyncIpadChromeArgs?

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
      if mode == "reader" {
        self.hostView?.isHidden = true
        self.updateScrollEdgeEffectState()
        return
      }
      if mode == "home" {
        self.ensureRegularTabBarMode()
      }
      self.applyEffectiveVisibility(animated: animated && mode != "reader")
      self.layoutAccessoryIfNeeded()
      self.coordinator?.safeAreaBridge.publishMetrics()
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
      self.rebuildButtons()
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
      guard let coordinator = self.coordinator else { return }
      if sizeClass == "regular" {
        self.ensureRegularTabBarMode()
        // If Split View expanded while PhoneDrawer was open in compact width,
        // cancel any leftover drawer fade so the top floating tab bar stays visible.
        coordinator.gestureBridge.handleScriptMessage([
          "channel": "drawer",
          "t": "cancel",
          "to": 0,
        ])
      }
      self.applyEffectiveVisibility(animated: false)
      self.layoutAccessoryIfNeeded()
      coordinator.safeAreaBridge.publishMetrics(force: true)
      DispatchQueue.main.async { [weak self, weak coordinator] in
        self?.layoutAccessoryIfNeeded()
        coordinator?.safeAreaBridge.publishMetrics()
      }
    }
  }

  public func reduceTransparencyDidChange(_ reduced: Bool) {
    runOnMainActor {
      self.refreshAppearance()
      self.rebuildButtons()
    }
  }

  // MARK: - N9 Command Handler

  @MainActor
  func apply(_ args: SyncIpadChromeArgs) {
    currentArgs = args
    ensureRegularTabBarMode()

    if renderedArgs != args {
      renderedArgs = args
      rebuildButtons()
    }

    applyEffectiveVisibility(animated: false)
    layoutAccessoryIfNeeded()
    coordinator?.safeAreaBridge.publishMetrics()
    DispatchQueue.main.async { [weak self] in
      self?.layoutAccessoryIfNeeded()
      self?.coordinator?.safeAreaBridge.publishMetrics()
    }
  }

  // MARK: - Main-Actor Setup & Layout

  @MainActor
  private func attachOnMain(to coordinator: NativeChromeCoordinator) {
    self.coordinator = coordinator
    ensureRegularTabBarMode()

    let container = coordinator.ipadAccessoryContainer
    let host = IPadAccessoryHostView(frame: .zero)
    host.isHidden = true
    host.accessibilityIdentifier = "lantern.ipad.accessory"
    host.onLayoutChanged = { [weak self] in
      self?.coordinator?.safeAreaBridge.publishMetrics()
    }

    let glassContainer = GlassSurface.makeContainerView(
      spacing: Self.buttonSpacing,
      surfaceColor: .clear
    )
    glassContainer.frame = host.bounds

    let stack = UIStackView()
    stack.axis = .horizontal
    stack.alignment = .center
    stack.spacing = Self.buttonSpacing
    stack.translatesAutoresizingMaskIntoConstraints = false
    glassContainer.contentView.addSubview(stack)
    NSLayoutConstraint.activate([
      stack.topAnchor.constraint(equalTo: glassContainer.contentView.topAnchor),
      stack.bottomAnchor.constraint(equalTo: glassContainer.contentView.bottomAnchor),
      stack.leadingAnchor.constraint(equalTo: glassContainer.contentView.leadingAnchor),
      stack.trailingAnchor.constraint(equalTo: glassContainer.contentView.trailingAnchor),
    ])

    host.addSubview(glassContainer)
    container.addSubview(host)

    self.hostView = host
    self.glassContainerView = glassContainer
    self.buttonStack = stack

    container.onLayoutMetricsChanged = { [weak self] in
      self?.layoutAccessoryIfNeeded()
      self?.coordinator?.safeAreaBridge.publishMetrics()
    }

    // Chain onto NativeTabBarModule's search-active callback without replacing N7's
    // hook, so the right-side accessory capsule yields cleanly when UISearchTab expands.
    if let tabBarModule = coordinator.module(named: "NativeTabBarModule") as? NativeTabBarModule {
      let existingActiveChanged = tabBarModule.onSearchActiveChanged
      tabBarModule.onSearchActiveChanged = { [weak self] active in
        existingActiveChanged?(active)
        self?.applyEffectiveVisibility(animated: !active)
        self?.layoutAccessoryIfNeeded()
      }
    }

    installScrollEdgeInteraction(on: host, webview: coordinator.webview)

    coordinator.ipadAccessorySnapshotProvider = { [weak self] rootView in
      self?.barSnapshot(in: rootView) ?? .hidden
    }

    refreshAppearance()
    layoutAccessoryIfNeeded()
  }

  @MainActor
  private func ensureRegularTabBarMode() {
    guard let tabBarController = coordinator?.tabBarController else { return }
    if #available(iOS 18.0, *) {
      if tabBarController.mode != .tabBar {
        tabBarController.mode = .tabBar
      }
    }
  }

  @MainActor
  private func installScrollEdgeInteraction(on host: UIView, webview: WKWebView?) {
    #if compiler(>=6.2)
      if #available(iOS 26.0, *) {
        let interaction = UIScrollEdgeElementContainerInteraction()
        interaction.edge = .top
        interaction.scrollView = webview?.scrollView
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
        if let interaction = scrollEdgeInteraction as? UIScrollEdgeElementContainerInteraction {
          interaction.scrollView = active ? coordinator.webview?.scrollView : nil
        }
      }
    #endif
  }

  @MainActor
  private var isEffectivelyVisible: Bool {
    guard let coordinator = coordinator, let args = currentArgs else { return false }
    guard args.visible else { return false }
    guard !coordinator.isReaderMode, coordinator.chromeMode == "home" else { return false }
    guard !coordinator.suppressedTop else { return false }
    guard !coordinator.tabBarController.isSearchActive else { return false }
    guard coordinator.safeAreaBridge.currentSizeClass == "regular" else { return false }
    return true
  }

  @MainActor
  private func applyEffectiveVisibility(animated: Bool) {
    guard let host = hostView else { return }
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
          withDuration: 0.14,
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
      host.alpha = 1
    }
    updateScrollEdgeEffectState()
  }

  @MainActor
  private func layoutAccessoryIfNeeded() {
    guard let coordinator = coordinator,
      let host = hostView,
      let glassContainer = glassContainerView,
      let stack = buttonStack
    else { return }

    let containerBounds = coordinator.ipadAccessoryContainer.bounds
    guard containerBounds.width > 0 else { return }

    let rootView = coordinator.rootViewController?.view ?? coordinator.ipadAccessoryContainer
    let safeInsets = rootView.safeAreaInsets
    let safeTop = safeInsets.top
    let safeLeft = safeInsets.left
    let safeRight = safeInsets.right

    let contentSize = stack.systemLayoutSizeFitting(UIView.layoutFittingCompressedSize)
    let width = max(0, contentSize.width)
    let height = Self.buttonSize

    let centerY = resolvedTopBarCenterY(in: rootView, safeTop: safeTop)
    let topY = max(safeTop + 4.0, floor(centerY - height * 0.5))
    let x = max(
      safeLeft + Self.trailingEdgeInset,
      containerBounds.width - safeRight - Self.trailingEdgeInset - width
    )

    let targetFrame = CGRect(x: x, y: topY, width: width, height: height)
    if host.frame != targetFrame {
      host.frame = targetFrame
    }
    if glassContainer.frame != host.bounds {
      glassContainer.frame = host.bounds
    }
  }

  /// Aligns the right-side accessory capsule vertically with iPadOS 26's top
  /// floating `UITabBar` platter when measurable, falling back cleanly inside
  /// the `safeTop + 60pt` top clearance band.
  @MainActor
  private func resolvedTopBarCenterY(in rootView: UIView, safeTop: CGFloat) -> CGFloat {
    guard let tabBarController = coordinator?.tabBarController, rootView.bounds.height > 0 else {
      return safeTop + Self.fallbackTopOffset + Self.buttonSize * 0.5
    }

    let tabBar = tabBarController.tabBar
    if !tabBar.isHidden, tabBar.alpha > 0.01 {
      let frameInRoot = tabBar.convert(tabBar.bounds, to: rootView)
      if !frameInRoot.isEmpty,
        frameInRoot.height > 0,
        frameInRoot.midY < rootView.bounds.height * 0.5
      {
        return frameInRoot.midY
      }
    }

    if let platterFrame = findTopFloatingTabPlatterFrame(
      in: tabBarController.view,
      rootView: rootView,
      depth: 0
    ) {
      return platterFrame.midY
    }

    return safeTop + Self.fallbackTopOffset + Self.buttonSize * 0.5
  }

  @MainActor
  private func findTopFloatingTabPlatterFrame(
    in container: UIView,
    rootView: UIView,
    depth: Int
  ) -> CGRect? {
    guard depth < 6 else { return nil }
    for subview in container.subviews {
      guard !subview.isHidden, subview.alpha > 0.01 else { continue }
      let className = NSStringFromClass(type(of: subview))
      if className.contains("FloatingTabBar") || className.contains("TabBarPlatter")
        || className.contains("FloatingTab")
      {
        let frame = subview.convert(subview.bounds, to: rootView)
        if !frame.isEmpty, frame.height >= 36, frame.height <= 80,
          frame.midY < rootView.bounds.height * 0.5
        {
          return frame
        }
      }
      if let nested = findTopFloatingTabPlatterFrame(in: subview, rootView: rootView, depth: depth + 1) {
        return nested
      }
    }
    return nil
  }

  @MainActor
  private func refreshAppearance() {
    guard let glassContainer = glassContainerView else { return }
    GlassSurface.applyContainerEffect(
      to: glassContainer,
      spacing: Self.buttonSpacing,
      surfaceColor: .clear
    )
  }

  // MARK: - Accessory Buttons & Native UIMenu

  @MainActor
  private func rebuildButtons() {
    guard let stack = buttonStack else { return }
    for view in stack.arrangedSubviews {
      stack.removeArrangedSubview(view)
      view.removeFromSuperview()
    }
    guard let args = currentArgs else {
      layoutAccessoryIfNeeded()
      return
    }

    if args.showSync {
      stack.addArrangedSubview(makeSyncButton(state: args.syncState))
    }
    if args.showImport {
      stack.addArrangedSubview(makeImportButton())
    }
    if let menuNodes = args.sortViewMenu, !menuNodes.isEmpty {
      stack.addArrangedSubview(makeShelfMoreButton(menuNodes: menuNodes))
    }
    stack.addArrangedSubview(makeAvatarButton(initials: args.avatarInitials))

    layoutAccessoryIfNeeded()
  }

  @MainActor
  private func makeBaseCircleButton(
    accessibilityIdentifier: String,
    accessibilityLabel: String
  ) -> (UIButton, UIButton.Configuration) {
    var config = GlassSurface.buttonConfiguration(
      prominent: false,
      accentColor: coordinator?.accentColor
    )
    config.cornerStyle = .capsule
    config.contentInsets = .zero
    config.baseForegroundColor = coordinator?.textPrimaryColor ?? .label

    let button = UIButton(configuration: config, primaryAction: nil)
    button.accessibilityIdentifier = accessibilityIdentifier
    button.accessibilityLabel = accessibilityLabel
    button.translatesAutoresizingMaskIntoConstraints = false
    NSLayoutConstraint.activate([
      button.widthAnchor.constraint(equalToConstant: Self.buttonSize),
      button.heightAnchor.constraint(equalToConstant: Self.buttonSize),
    ])
    return (button, config)
  }

  @MainActor
  private func makeSyncButton(state: String) -> UIButton {
    let symbolName: String
    let tint: UIColor
    switch state {
    case "syncing":
      symbolName = "arrow.clockwise"
      tint = coordinator?.textPrimaryColor ?? .label
    case "ok":
      symbolName = "checkmark"
      tint = .systemGreen
    case "failed":
      symbolName = "exclamationmark.circle"
      tint = .systemRed
    default:
      symbolName = "arrow.triangle.2.circlepath"
      tint = coordinator?.textPrimaryColor ?? .label
    }

    let (button, baseConfig) = makeBaseCircleButton(
      accessibilityIdentifier: "lantern.ipad.sync",
      accessibilityLabel: "Sync"
    )
    var config = baseConfig
    let symbolConfig = UIImage.SymbolConfiguration(pointSize: 17, weight: .medium)
    config.image = UIImage(systemName: symbolName, withConfiguration: symbolConfig)
    config.baseForegroundColor = tint
    button.configuration = config

    button.addAction(
      UIAction { [weak self] _ in
        self?.emitNavAction(actionId: "sync", menuItemId: nil, haptic: true)
      },
      for: .touchUpInside
    )

    if state == "failed" {
      let dot = UIView()
      dot.backgroundColor = .systemRed
      dot.layer.cornerRadius = 4.0
      dot.layer.borderWidth = 1.5
      dot.layer.borderColor = (coordinator?.surfaceColor ?? .systemBackground).cgColor
      dot.isUserInteractionEnabled = false
      dot.translatesAutoresizingMaskIntoConstraints = false
      button.addSubview(dot)
      NSLayoutConstraint.activate([
        dot.widthAnchor.constraint(equalToConstant: 8.0),
        dot.heightAnchor.constraint(equalToConstant: 8.0),
        dot.topAnchor.constraint(equalTo: button.topAnchor, constant: 6.0),
        dot.trailingAnchor.constraint(equalTo: button.trailingAnchor, constant: -6.0),
      ])
    }

    if state == "syncing", !UIAccessibility.isReduceMotionEnabled {
      DispatchQueue.main.async {
        guard let imageView = button.imageView else { return }
        if imageView.layer.animation(forKey: Self.syncSpinAnimationKey) == nil {
          let spin = CABasicAnimation(keyPath: "transform.rotation.z")
          spin.fromValue = 0
          spin.toValue = Double.pi * 2
          spin.duration = 1.0
          spin.repeatCount = .infinity
          spin.isRemovedOnCompletion = false
          imageView.layer.add(spin, forKey: Self.syncSpinAnimationKey)
        }
      }
    }

    return button
  }

  @MainActor
  private func makeImportButton() -> UIButton {
    let (button, baseConfig) = makeBaseCircleButton(
      accessibilityIdentifier: "lantern.ipad.import",
      accessibilityLabel: "Import"
    )
    var config = baseConfig
    let symbolConfig = UIImage.SymbolConfiguration(pointSize: 17, weight: .medium)
    config.image = UIImage(systemName: "plus", withConfiguration: symbolConfig)
    button.configuration = config

    button.addAction(
      UIAction { [weak self] _ in
        self?.emitNavAction(actionId: "import", menuItemId: nil, haptic: true)
      },
      for: .touchUpInside
    )
    return button
  }

  @MainActor
  private func makeShelfMoreButton(menuNodes: [IPadMenuNodeArgs]) -> UIButton {
    let (button, baseConfig) = makeBaseCircleButton(
      accessibilityIdentifier: "lantern.ipad.shelfMore",
      accessibilityLabel: "More"
    )
    var config = baseConfig
    let symbolConfig = UIImage.SymbolConfiguration(pointSize: 17, weight: .medium)
    config.image = UIImage(systemName: "ellipsis", withConfiguration: symbolConfig)
    button.configuration = config
    button.menu = buildMenu(nodes: menuNodes, actionId: "shelfMore")
    button.showsMenuAsPrimaryAction = true
    return button
  }

  @MainActor
  private func makeAvatarButton(initials: String) -> UIButton {
    let label = initials.trimmingCharacters(in: .whitespacesAndNewlines)
    let display = label.isEmpty ? "·" : label
    let (button, baseConfig) = makeBaseCircleButton(
      accessibilityIdentifier: "lantern.ipad.avatar",
      accessibilityLabel: "Settings"
    )
    var config = baseConfig
    let baseFont = UIFont.systemFont(ofSize: 15, weight: .semibold)
    let serifFont: UIFont = {
      if let desc = baseFont.fontDescriptor.withDesign(.serif) {
        return UIFont(descriptor: desc, size: 15)
      }
      return baseFont
    }()
    config.attributedTitle = AttributedString(
      display,
      attributes: AttributeContainer([.font: serifFont])
    )
    button.configuration = config

    button.addAction(
      UIAction { [weak self] _ in
        self?.emitNavAction(actionId: "avatar", menuItemId: nil, haptic: true)
      },
      for: .touchUpInside
    )
    return button
  }

  @MainActor
  private func buildMenu(nodes: [IPadMenuNodeArgs], actionId: String) -> UIMenu {
    let elements = nodes.map { buildMenuElement($0, actionId: actionId) }
    return UIMenu(title: "", children: elements)
  }

  @MainActor
  private func buildMenuElement(_ node: IPadMenuNodeArgs, actionId: String) -> UIMenuElement {
    let image = node.sfSymbol.flatMap { UIImage(systemName: $0) }
    if let children = node.children, !children.isEmpty {
      let childElements = children.map { buildMenuElement($0, actionId: actionId) }
      let options: UIMenu.Options = (node.inline == true) ? .displayInline : []
      return UIMenu(title: node.title, image: image, options: options, children: childElements)
    }

    var attributes: UIMenuElement.Attributes = []
    if node.destructive == true { attributes.insert(.destructive) }
    if node.disabled == true { attributes.insert(.disabled) }

    let nodeId = node.id
    return UIAction(
      title: node.title,
      subtitle: node.subtitle,
      image: image,
      attributes: attributes,
      state: (node.checked == true) ? .on : .off
    ) { [weak self] _ in
      self?.emitNavAction(actionId: actionId, menuItemId: nodeId, haptic: false)
    }
  }

  @MainActor
  private func emitNavAction(actionId: String, menuItemId: String?, haptic: Bool) {
    if haptic {
      let generator = UIImpactFeedbackGenerator(style: .light)
      generator.impactOccurred()
    }
    guard let plugin = coordinator?.plugin else { return }
    do {
      try plugin.trigger(
        "navAction",
        data: IPadNavActionEvent(actionId: actionId, menuItemId: menuItemId)
      )
    } catch {
      // Non-fatal: plugin listeners may not be attached yet.
    }
  }

  // MARK: - Inspection Snapshot

  @MainActor
  private func barSnapshot(in rootView: UIView) -> NativeChromeBarSnapshot {
    guard let coordinator = coordinator, let host = hostView else { return .hidden }
    let containerOpacity = Double(
      coordinator.ipadAccessoryContainer.layer.presentation()?.opacity
        ?? coordinator.ipadAccessoryContainer.layer.opacity
    )
    let effectiveAlpha = Double(host.alpha) * containerOpacity
    let visible =
      isEffectivelyVisible
      && !coordinator.ipadAccessoryContainer.isHidden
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

// MARK: - LanternIOSPlugin N9 Command Extension

extension LanternIOSPlugin {
  @objc public func syncIpadChrome(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SyncIpadChromeArgs.self)
    DispatchQueue.main.async { [weak self] in
      MainActor.assumeIsolated {
        guard let self = self else {
          invoke.resolve()
          return
        }
        if let module = self.coordinator.module(named: "NativeIPadChromeModule")
          as? NativeIPadChromeModule
        {
          module.apply(args)
        }
        invoke.resolve()
      }
    }
  }
}
