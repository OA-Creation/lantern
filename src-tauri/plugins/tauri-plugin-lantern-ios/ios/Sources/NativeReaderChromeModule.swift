// Native iOS & iPadOS Liquid Glass reader chrome module (top bar & bottom tray).
//
// Design contract (maple 2026-12-15):
// - Hidden by default while reading: `readerChromeContainer` and `overlayView`
//   stay strictly hidden (`isHidden = true`, zero glass, zero clearance reflow).
// - When the reader menu is summoned (center double-tap / whitespace tap / quiet
//   chapter strip), presents native UIKit Liquid Glass controls over `WKWebView`:
//   1. Top bar: circular glass Back button, floating 2-line Book/Chapter capsule
//      (width-capped and centered on iPad regular width), and circular glass AI
//      button bearing Lantern's custom lamp-flame `AiMark` glyph.
//   2. Bottom tray: rounded Liquid Glass capsule tray (full-width inset on iPhone
//      and compact Split View; centered <= 540pt on iPad regular width) holding a
//      native `UISlider` progress scrubber with chapter tick marks and a 120 Hz
//      floating glass drag-preview pill, tappable progress readout + optional PDF
//      zoom buttons, and the 5-button reader action row (Contents, Search,
//      Traces, Read Aloud, Aa Typography).
// - Empty areas outside the top pills and bottom tray return `nil` from `hitTest`
//   so tapping the page reaches `WKWebView` and triggers active-shield dismiss
//   with zero tap-through.
// - Leaving `/reader/*` or starting the native book-close morph hides both bars
//   synchronously with zero glass residue.

import QuartzCore
import Tauri
import UIKit
import WebKit

// MARK: - Lantern Custom Glyphs

@MainActor
public enum LanternGlyphs {
  /// Renders Lantern's signature lamp-flame `AiMark` vector (`src/components/icons.ts`)
  /// as a crisp template `UIImage` matching UIKit button tinting across light/dark/accent.
  public static func aiMarkImage(pointSize: CGFloat = 20.0, strokeWeight: CGFloat = 1.55) -> UIImage {
    let size = CGSize(width: pointSize, height: pointSize)
    let format = UIGraphicsImageRendererFormat()
    format.opaque = false
    format.scale = 0
    let renderer = UIGraphicsImageRenderer(size: size, format: format)
    let image = renderer.image { ctx in
      let cg = ctx.cgContext
      let scale = pointSize / 24.0
      cg.scaleBy(x: scale, y: scale)
      cg.setStrokeColor(UIColor.label.cgColor)
      cg.setLineWidth(strokeWeight)
      cg.setLineCap(.round)
      cg.setLineJoin(.round)

      // Outer flame contour:
      // M12.3 2.6 c0.6 3.4 5.2 5.9 5.2 10.6 a5.5 5.5 0 0 1 -11 0.1
      // c0 -2.4 1.2 -4.1 2.6 -5.2 c0.3 1.6 1.1 2.5 2.1 2.8 c-0.6 -3 -0.2 -5.9 1.1 -8.3 Z
      let flame = UIBezierPath()
      flame.move(to: CGPoint(x: 12.3, y: 2.6))
      flame.addCurve(
        to: CGPoint(x: 17.5, y: 13.2),
        controlPoint1: CGPoint(x: 12.9, y: 6.0),
        controlPoint2: CGPoint(x: 17.5, y: 8.5)
      )
      flame.addArc(
        withCenter: CGPoint(x: 12.0, y: 13.25),
        radius: 5.5,
        startAngle: atan2(13.2 - 13.25, 17.5 - 12.0),
        endAngle: atan2(13.3 - 13.25, 6.5 - 12.0),
        clockwise: true
      )
      flame.addCurve(
        to: CGPoint(x: 9.1, y: 8.1),
        controlPoint1: CGPoint(x: 6.5, y: 10.9),
        controlPoint2: CGPoint(x: 7.7, y: 9.2)
      )
      flame.addCurve(
        to: CGPoint(x: 11.2, y: 10.9),
        controlPoint1: CGPoint(x: 9.4, y: 9.7),
        controlPoint2: CGPoint(x: 10.2, y: 10.6)
      )
      flame.addCurve(
        to: CGPoint(x: 12.3, y: 2.6),
        controlPoint1: CGPoint(x: 10.6, y: 7.9),
        controlPoint2: CGPoint(x: 11.0, y: 5.0)
      )
      flame.close()
      cg.addPath(flame.cgPath)
      cg.strokePath()

      // Lamp base curve: M8.2 21.4 c2.5 0.3 5.1 0.3 7.6 0
      let base = UIBezierPath()
      base.move(to: CGPoint(x: 8.2, y: 21.4))
      base.addCurve(
        to: CGPoint(x: 15.8, y: 21.4),
        controlPoint1: CGPoint(x: 10.7, y: 21.7),
        controlPoint2: CGPoint(x: 13.3, y: 21.7)
      )
      cg.addPath(base.cgPath)
      cg.strokePath()
    }
    return image.withRenderingMode(.alwaysTemplate)
  }
}

// MARK: - Wire Payloads

struct ReaderScrubberTickArgs: Decodable, Equatable {
  let fraction: Double
  let label: String
}

struct ReaderChromeActionArgs: Decodable, Equatable {
  let id: String
  let label: String
  let sfSymbol: String
  let active: Bool?
  let disabled: Bool?
}

struct ReaderPdfZoomArgs: Decodable, Equatable {
  let label: String
  let isFit: Bool?
}

struct SyncReaderChromeArgs: Decodable, Equatable {
  let visible: Bool
  let animated: Bool?
  let bookTitle: String?
  let locationLabel: String?
  let backLabel: String?
  let aiLabel: String?
  let aiActive: Bool?
  let supportsScrubber: Bool?
  let progress: Double?
  let readoutText: String?
  let readoutInteractive: Bool?
  let readoutAccessibilityLabel: String?
  let scrubberTicks: [ReaderScrubberTickArgs]?
  let pdfZoom: ReaderPdfZoomArgs?
  let actions: [ReaderChromeActionArgs]?
}

private struct ReaderChromeActionEvent: Encodable {
  let actionId: String
}

private struct ReaderScrubberCommitEvent: Encodable {
  let fraction: Double
}

// MARK: - Passthrough Host Views

/// Top bar strip that captures hits only on its interactive glass pills and
/// lets taps in empty gaps pass straight through to `WKWebView`.
private final class ReaderTopBarHostView: UIView {
  weak var leadingGlass: UIView?
  weak var titleGlass: UIView?
  weak var trailingGlass: UIView?

  override init(frame: CGRect) {
    super.init(frame: frame)
    backgroundColor = .clear
    isOpaque = false
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
    guard !isHidden, alpha > 0.01, isUserInteractionEnabled else { return nil }
    guard bounds.contains(point) else { return nil }
    if let hit = super.hitTest(point, with: event) {
      if let leading = leadingGlass, !leading.isHidden, hit.isDescendant(of: leading) {
        return hit
      }
      if let trailing = trailingGlass, !trailing.isHidden, hit.isDescendant(of: trailing) {
        return hit
      }
      if let title = titleGlass, !title.isHidden, hit.isDescendant(of: title) {
        // Consume taps on the center title pill so tapping it never dismisses or leaks.
        return title
      }
    }
    return nil
  }
}

/// Bottom container that captures hits inside the floating glass tray (and
/// never lets taps inside the tray leak to `WKWebView`) while passing through
/// all pixels outside the tray (e.g. left/right of iPad's centered capsule).
private final class ReaderBottomTrayHostView: UIView {
  weak var trayView: UIView?

  override init(frame: CGRect) {
    super.init(frame: frame)
    backgroundColor = .clear
    isOpaque = false
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
    guard !isHidden, alpha > 0.01, isUserInteractionEnabled else { return nil }
    guard let tray = trayView, !tray.isHidden else { return nil }
    let pointInTray = convert(point, to: tray)
    guard tray.bounds.contains(pointInTray) else { return nil }
    return tray.hitTest(pointInTray, with: event) ?? tray
  }
}

// MARK: - Native Progress Scrubber with Chapter Ticks

private final class ReaderScrubberTrackView: UIView {
  let slider = UISlider()
  private let ticksContainer = UIView()
  private var tickViews: [UIView] = []
  private var ticks: [ReaderScrubberTickArgs] = []
  private var tickColor: UIColor = UIColor.secondaryLabel.withAlphaComponent(0.45)

  var onDragBegin: ((Float) -> Void)?
  var onDragChange: ((Float) -> Void)?
  var onDragCommit: ((Float) -> Void)?
  var onDragCancel: (() -> Void)?

  private(set) var isDragging: Bool = false

  override init(frame: CGRect) {
    super.init(frame: frame)
    backgroundColor = .clear
    isOpaque = false

    ticksContainer.isUserInteractionEnabled = false
    ticksContainer.backgroundColor = .clear
    addSubview(ticksContainer)

    slider.minimumValue = 0
    slider.maximumValue = 1
    slider.isContinuous = true
    slider.accessibilityIdentifier = "lantern.reader.scrubber"
    slider.addTarget(self, action: #selector(handleTouchDown), for: .touchDown)
    slider.addTarget(self, action: #selector(handleValueChanged), for: .valueChanged)
    slider.addTarget(self, action: #selector(handleTouchUp), for: [.touchUpInside, .touchUpOutside])
    slider.addTarget(self, action: #selector(handleTouchCancel), for: .touchCancel)
    addSubview(slider)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    slider.frame = bounds
    ticksContainer.frame = bounds
    layoutTicks()
  }

  func updateProgress(_ progressPercent: Double) {
    guard !isDragging else { return }
    let fraction = max(0.0, min(1.0, progressPercent / 100.0))
    slider.value = Float(fraction)
  }

  func updateTicks(_ newTicks: [ReaderScrubberTickArgs]) {
    guard newTicks != ticks else { return }
    ticks = newTicks
    for v in tickViews {
      v.removeFromSuperview()
    }
    tickViews.removeAll(keepingCapacity: true)
    // Cap rendered tick marks to keep dense books crisp and fast.
    let strideStep = max(1, newTicks.count / 48)
    for idx in stride(from: 0, to: newTicks.count, by: strideStep) {
      let tick = UIView()
      tick.backgroundColor = tickColor
      tick.layer.cornerRadius = 0.75
      tick.isUserInteractionEnabled = false
      ticksContainer.addSubview(tick)
      tickViews.append(tick)
    }
    layoutTicks()
  }

  func updateColors(accent: UIColor, muted: UIColor) {
    slider.minimumTrackTintColor = accent
    slider.maximumTrackTintColor = muted.withAlphaComponent(0.24)
    tickColor = muted.withAlphaComponent(0.45)
    for v in tickViews {
      v.backgroundColor = tickColor
    }
  }

  func thumbCenterX(in targetView: UIView) -> CGFloat {
    let track = slider.trackRect(forBounds: slider.bounds)
    let thumb = slider.thumbRect(forBounds: slider.bounds, trackRect: track, value: slider.value)
    let point = CGPoint(x: thumb.midX, y: thumb.midY)
    return slider.convert(point, to: targetView).x
  }

  private func layoutTicks() {
    guard !tickViews.isEmpty, !ticks.isEmpty else { return }
    let track = slider.trackRect(forBounds: slider.bounds)
    guard track.width > 0 else { return }
    let strideStep = max(1, ticks.count / 48)
    var viewIdx = 0
    for idx in stride(from: 0, to: ticks.count, by: strideStep) {
      guard viewIdx < tickViews.count else { break }
      let frac = CGFloat(max(0.0, min(1.0, ticks[idx].fraction)))
      let x = track.minX + frac * track.width
      tickViews[viewIdx].frame = CGRect(x: x - 0.75, y: track.midY - 2.25, width: 1.5, height: 4.5)
      viewIdx += 1
    }
  }

  @objc private func handleTouchDown() {
    isDragging = true
    onDragBegin?(slider.value)
  }

  @objc private func handleValueChanged() {
    if !isDragging {
      isDragging = true
      onDragBegin?(slider.value)
    }
    onDragChange?(slider.value)
  }

  @objc private func handleTouchUp() {
    guard isDragging else { return }
    isDragging = false
    onDragCommit?(slider.value)
  }

  @objc private func handleTouchCancel() {
    guard isDragging else { return }
    isDragging = false
    onDragCancel?()
  }
}

// MARK: - NativeReaderChromeModule

@objc(NativeReaderChromeModule)
public final class NativeReaderChromeModule: NSObject, ChromeOverlayModule {
  public let moduleName: String = "NativeReaderChromeModule"

  private static let buttonSize: CGFloat = 44.0
  private static let topBarVerticalPadding: CGFloat = 4.0
  private static let topBarPillSpacing: CGFloat = 8.0
  private static let ipadTitleMaxWidth: CGFloat = 420.0
  private static let ipadTrayMaxWidth: CGFloat = 540.0
  private static let trayCornerRadius: CGFloat = 28.0
  private static let scrubberHeight: CGFloat = 34.0
  private static let readoutRowHeight: CGFloat = 34.0
  private static let actionsRowHeight: CGFloat = 54.0
  private static let tooltipHeight: CGFloat = 32.0

  private weak var coordinator: NativeChromeCoordinator?

  // Top bar hierarchy
  private var topBarHost: ReaderTopBarHostView?
  private var leadingGlassView: UIVisualEffectView?
  private var trailingGlassView: UIVisualEffectView?
  private var titleGlassView: UIVisualEffectView?
  private var backButton: UIButton?
  private var aiButton: UIButton?
  private var titleStack: UIStackView?
  private var bookTitleLabel: UILabel?
  private var locationSubtitleLabel: UILabel?

  // Bottom tray hierarchy
  private var bottomTrayHost: ReaderBottomTrayHostView?
  private var trayEffectView: UIVisualEffectView?
  private var scrubberView: ReaderScrubberTrackView?
  private var readoutRowView: UIView?
  private var readoutButton: UIButton?
  private var pdfZoomStack: UIStackView?
  private var pdfZoomFitButton: UIButton?
  private var actionsStack: UIStackView?

  // Scrubber floating glass preview pill (unclipped sibling inside bottomTrayHost)
  private var tooltipEffectView: UIVisualEffectView?
  private var tooltipLabel: UILabel?
  private let tickHaptic = UISelectionFeedbackGenerator()
  private var lastDragTickIndex: Int = -1

  // Live state
  private var currentArgs: SyncReaderChromeArgs?
  private var renderedActions: [ReaderChromeActionArgs] = []
  private var desiredVisible: Bool = false
  private var isTransitioningOut: Bool = false
  private var visibilityToken: Int = 0
  private var activeAnimator: UIViewPropertyAnimator?
  private var lastSyncedProgress: Double = 0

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
      if mode != "reader" {
        self.setChromeVisible(false, animated: false)
      }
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

  public func sizeClassDidChange(_ sizeClass: String) {
    runOnMainActor {
      self.layoutChromeIfNeeded()
    }
  }

  public func reduceTransparencyDidChange(_ reduced: Bool) {
    runOnMainActor {
      self.refreshAppearance()
    }
  }

  // MARK: - Command Application

  @MainActor
  func apply(_ args: SyncReaderChromeArgs) {
    guard let coordinator = coordinator else { return }
    currentArgs = args

    // Never show reader chrome outside reader mode.
    guard coordinator.isReaderMode else {
      setChromeVisible(false, animated: false)
      return
    }

    updateContent(from: args)
    layoutChromeIfNeeded()

    let animated = args.animated ?? true
    setChromeVisible(args.visible, animated: animated)
  }

  // MARK: - Main-Actor Setup

  @MainActor
  private func attachOnMain(to coordinator: NativeChromeCoordinator) {
    self.coordinator = coordinator
    let container = coordinator.readerChromeContainer

    // 1. Top bar
    let topHost = ReaderTopBarHostView(frame: .zero)
    topHost.isHidden = true
    topHost.accessibilityIdentifier = "lantern.reader.topBar"

    let leadingGlass = GlassSurface.makeContainerView(spacing: Self.topBarPillSpacing)
    let backBtn = makeCircleButton(
      accessibilityId: "lantern.reader.back",
      accessibilityLabel: "Back",
      image: UIImage(
        systemName: "chevron.backward",
        withConfiguration: UIImage.SymbolConfiguration(pointSize: 17, weight: .semibold)
      ),
      tint: coordinator.textPrimaryColor
    ) { [weak self] in
      // Hide synchronously before notifying JS so PR #573's native book-close
      // snapshot captures pure paper with zero glass residue.
      self?.setChromeVisible(false, animated: false)
      self?.emitAction("back", haptic: true)
    }
    backBtn.translatesAutoresizingMaskIntoConstraints = false
    leadingGlass.contentView.addSubview(backBtn)
    NSLayoutConstraint.activate([
      backBtn.leadingAnchor.constraint(equalTo: leadingGlass.contentView.leadingAnchor),
      backBtn.trailingAnchor.constraint(equalTo: leadingGlass.contentView.trailingAnchor),
      backBtn.topAnchor.constraint(equalTo: leadingGlass.contentView.topAnchor),
      backBtn.bottomAnchor.constraint(equalTo: leadingGlass.contentView.bottomAnchor),
    ])

    let titleGlass = GlassSurface.makeEffectView(
      style: .regular,
      interactive: false,
      cornerRadius: Self.buttonSize * 0.5,
      surfaceColor: coordinator.surfaceColor
    )
    titleGlass.accessibilityIdentifier = "lantern.reader.titlePill"

    let titleLbl = UILabel()
    titleLbl.font = UIFont.systemFont(ofSize: 14, weight: .semibold)
    titleLbl.textAlignment = .center
    titleLbl.lineBreakMode = .byTruncatingTail
    titleLbl.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

    let subLbl = UILabel()
    subLbl.font = UIFont.systemFont(ofSize: 11.5, weight: .regular)
    subLbl.textAlignment = .center
    subLbl.lineBreakMode = .byTruncatingTail
    subLbl.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

    let tStack = UIStackView(arrangedSubviews: [titleLbl, subLbl])
    tStack.axis = .vertical
    tStack.alignment = .fill
    tStack.distribution = .fill
    tStack.spacing = 1
    tStack.isUserInteractionEnabled = false
    tStack.translatesAutoresizingMaskIntoConstraints = false
    titleGlass.contentView.addSubview(tStack)
    NSLayoutConstraint.activate([
      tStack.leadingAnchor.constraint(equalTo: titleGlass.contentView.leadingAnchor, constant: 16),
      tStack.trailingAnchor.constraint(equalTo: titleGlass.contentView.trailingAnchor, constant: -16),
      tStack.centerYAnchor.constraint(equalTo: titleGlass.contentView.centerYAnchor),
    ])

    let trailingGlass = GlassSurface.makeContainerView(spacing: Self.topBarPillSpacing)
    let aiBtn = makeCircleButton(
      accessibilityId: "lantern.reader.ai",
      accessibilityLabel: "AI",
      image: LanternGlyphs.aiMarkImage(pointSize: 20, strokeWeight: 1.55),
      tint: coordinator.textPrimaryColor
    ) { [weak self] in
      self?.emitAction("ai", haptic: true)
    }
    aiBtn.translatesAutoresizingMaskIntoConstraints = false
    trailingGlass.contentView.addSubview(aiBtn)
    NSLayoutConstraint.activate([
      aiBtn.leadingAnchor.constraint(equalTo: trailingGlass.contentView.leadingAnchor),
      aiBtn.trailingAnchor.constraint(equalTo: trailingGlass.contentView.trailingAnchor),
      aiBtn.topAnchor.constraint(equalTo: trailingGlass.contentView.topAnchor),
      aiBtn.bottomAnchor.constraint(equalTo: trailingGlass.contentView.bottomAnchor),
    ])

    topHost.addSubview(leadingGlass)
    topHost.addSubview(titleGlass)
    topHost.addSubview(trailingGlass)
    topHost.leadingGlass = leadingGlass
    topHost.titleGlass = titleGlass
    topHost.trailingGlass = trailingGlass
    container.addSubview(topHost)

    self.topBarHost = topHost
    self.leadingGlassView = leadingGlass
    self.titleGlassView = titleGlass
    self.trailingGlassView = trailingGlass
    self.backButton = backBtn
    self.aiButton = aiBtn
    self.titleStack = tStack
    self.bookTitleLabel = titleLbl
    self.locationSubtitleLabel = subLbl

    // 2. Bottom tray
    let bottomHost = ReaderBottomTrayHostView(frame: .zero)
    bottomHost.isHidden = true
    bottomHost.accessibilityIdentifier = "lantern.reader.bottomBar"

    let tray = GlassSurface.makeEffectView(
      style: .regular,
      interactive: true,
      cornerRadius: Self.trayCornerRadius,
      surfaceColor: coordinator.surfaceColor
    )
    tray.accessibilityIdentifier = "lantern.reader.bottomTray"
    bottomHost.addSubview(tray)
    bottomHost.trayView = tray

    // Scrubber
    let scrubber = ReaderScrubberTrackView(frame: .zero)
    scrubber.onDragBegin = { [weak self] value in
      self?.handleScrubberDragBegin(value)
    }
    scrubber.onDragChange = { [weak self] value in
      self?.handleScrubberDragChange(value)
    }
    scrubber.onDragCommit = { [weak self] value in
      self?.handleScrubberDragCommit(value)
    }
    scrubber.onDragCancel = { [weak self] in
      self?.handleScrubberDragCancel()
    }
    tray.contentView.addSubview(scrubber)

    // Readout row (+ optional PDF zoom controls)
    let readoutRow = UIView(frame: .zero)
    readoutRow.backgroundColor = .clear

    var readoutCfg = UIButton.Configuration.plain()
    readoutCfg.contentInsets = NSDirectionalEdgeInsets(top: 4, leading: 12, bottom: 4, trailing: 12)
    let rBtn = UIButton(configuration: readoutCfg, primaryAction: UIAction { [weak self] _ in
      guard self?.currentArgs?.readoutInteractive == true else { return }
      self?.emitAction("cycleReadout", haptic: false)
    })
    rBtn.accessibilityIdentifier = "lantern.reader.readout"
    readoutRow.addSubview(rBtn)

    let zoomStack = UIStackView()
    zoomStack.axis = .horizontal
    zoomStack.alignment = .center
    zoomStack.spacing = 4
    zoomStack.isHidden = true

    let minusBtn = makeSmallPdfZoomButton(symbol: "minus", accessibilityId: "lantern.reader.pdfZoomOut") { [weak self] in
      self?.emitAction("pdfZoomOut", haptic: false)
    }
    var fitCfg = UIButton.Configuration.plain()
    fitCfg.contentInsets = NSDirectionalEdgeInsets(top: 4, leading: 6, bottom: 4, trailing: 6)
    let fitBtn = UIButton(configuration: fitCfg, primaryAction: UIAction { [weak self] _ in
      self?.emitAction("pdfZoomFit", haptic: false)
    })
    fitBtn.accessibilityIdentifier = "lantern.reader.pdfZoomFit"
    let plusBtn = makeSmallPdfZoomButton(symbol: "plus", accessibilityId: "lantern.reader.pdfZoomIn") { [weak self] in
      self?.emitAction("pdfZoomIn", haptic: false)
    }
    zoomStack.addArrangedSubview(minusBtn)
    zoomStack.addArrangedSubview(fitBtn)
    zoomStack.addArrangedSubview(plusBtn)
    readoutRow.addSubview(zoomStack)
    tray.contentView.addSubview(readoutRow)

    // 5-button action bar
    let actions = UIStackView()
    actions.axis = .horizontal
    actions.alignment = .fill
    actions.distribution = .fillEqually
    actions.spacing = 2
    tray.contentView.addSubview(actions)

    // Floating drag-preview pill (sibling of tray inside bottomHost so it is never clipped)
    let tooltip = GlassSurface.makeEffectView(
      style: .regular,
      interactive: false,
      cornerRadius: Self.tooltipHeight * 0.5,
      surfaceColor: coordinator.surfaceColor
    )
    tooltip.isUserInteractionEnabled = false
    tooltip.isHidden = true
    tooltip.alpha = 0
    tooltip.accessibilityIdentifier = "lantern.reader.scrubberTooltip"

    let tLabel = UILabel()
    tLabel.font = UIFont.monospacedDigitSystemFont(ofSize: 12.5, weight: .medium)
    tLabel.textAlignment = .center
    tLabel.lineBreakMode = .byTruncatingTail
    tLabel.translatesAutoresizingMaskIntoConstraints = false
    tooltip.contentView.addSubview(tLabel)
    NSLayoutConstraint.activate([
      tLabel.leadingAnchor.constraint(equalTo: tooltip.contentView.leadingAnchor, constant: 12),
      tLabel.trailingAnchor.constraint(equalTo: tooltip.contentView.trailingAnchor, constant: -12),
      tLabel.centerYAnchor.constraint(equalTo: tooltip.contentView.centerYAnchor),
    ])
    bottomHost.addSubview(tooltip)

    container.addSubview(bottomHost)

    self.bottomTrayHost = bottomHost
    self.trayEffectView = tray
    self.scrubberView = scrubber
    self.readoutRowView = readoutRow
    self.readoutButton = rBtn
    self.pdfZoomStack = zoomStack
    self.pdfZoomFitButton = fitBtn
    self.actionsStack = actions
    self.tooltipEffectView = tooltip
    self.tooltipLabel = tLabel

    // Layout observer
    let existingLayoutChanged = container.onLayoutMetricsChanged
    container.onLayoutMetricsChanged = { [weak self] in
      existingLayoutChanged?()
      self?.layoutChromeIfNeeded()
    }

    // Coordinator inspection & visibility providers
    coordinator.readerChromeActiveProvider = { [weak self] in
      guard let self = self else { return false }
      return self.desiredVisible || self.isTransitioningOut
    }
    coordinator.readerTopBarSnapshotProvider = { [weak self] rootView in
      self?.topBarSnapshot(in: rootView) ?? .hidden
    }
    coordinator.readerBottomBarSnapshotProvider = { [weak self] rootView in
      self?.bottomBarSnapshot(in: rootView) ?? .hidden
    }

    refreshAppearance()
    layoutChromeIfNeeded()
  }

  // MARK: - Content Synchronization

  @MainActor
  private func updateContent(from args: SyncReaderChromeArgs) {
    let bookTitle = args.bookTitle ?? ""
    let location = args.locationLabel ?? ""
    bookTitleLabel?.text = bookTitle
    locationSubtitleLabel?.text = location
    locationSubtitleLabel?.isHidden = location.isEmpty

    if let backLabel = args.backLabel, !backLabel.isEmpty {
      backButton?.accessibilityLabel = backLabel
    }
    if let aiLabel = args.aiLabel, !aiLabel.isEmpty {
      aiButton?.accessibilityLabel = aiLabel
    }
    updateAiButtonTint(active: args.aiActive ?? false)

    let supportsScrubber = args.supportsScrubber ?? false
    scrubberView?.isHidden = !supportsScrubber
    let progress = args.progress ?? 0.0
    lastSyncedProgress = progress
    if supportsScrubber {
      scrubberView?.updateProgress(progress)
      scrubberView?.updateTicks(args.scrubberTicks ?? [])
    }

    updateReadoutButton(
      text: args.readoutText ?? "",
      interactive: args.readoutInteractive ?? false,
      accessibilityLabel: args.readoutAccessibilityLabel ?? ""
    )

    if let zoom = args.pdfZoom {
      pdfZoomStack?.isHidden = false
      var cfg = pdfZoomFitButton?.configuration ?? UIButton.Configuration.plain()
      let font = UIFont.monospacedDigitSystemFont(ofSize: 12, weight: .medium)
      cfg.attributedTitle = AttributedString(
        zoom.label,
        attributes: AttributeContainer([
          .font: font,
          .foregroundColor: coordinator?.textPrimaryColor ?? UIColor.label,
        ])
      )
      pdfZoomFitButton?.configuration = cfg
    } else {
      pdfZoomStack?.isHidden = true
    }

    let nextActions = args.actions ?? []
    if nextActions != renderedActions {
      renderedActions = nextActions
      rebuildActionButtons(nextActions)
    }
  }

  @MainActor
  private func updateReadoutButton(text: String, interactive: Bool, accessibilityLabel: String) {
    guard let btn = readoutButton else { return }
    var cfg = btn.configuration ?? UIButton.Configuration.plain()
    let font = UIFont.monospacedDigitSystemFont(ofSize: 12.5, weight: .medium)
    cfg.attributedTitle = AttributedString(
      text,
      attributes: AttributeContainer([
        .font: font,
        .foregroundColor: UIColor.secondaryLabel,
      ])
    )
    btn.configuration = cfg
    btn.isUserInteractionEnabled = interactive
    btn.accessibilityLabel = accessibilityLabel.isEmpty ? text : accessibilityLabel
  }

  @MainActor
  private func updateAiButtonTint(active: Bool) {
    guard let btn = aiButton, let coordinator = coordinator else { return }
    var cfg = btn.configuration ?? GlassSurface.buttonConfiguration(prominent: false, accentColor: coordinator.accentColor)
    cfg.baseForegroundColor = active ? coordinator.accentColor : coordinator.textPrimaryColor
    btn.configuration = cfg
  }

  @MainActor
  private func rebuildActionButtons(_ actions: [ReaderChromeActionArgs]) {
    guard let stack = actionsStack else { return }
    for view in stack.arrangedSubviews {
      stack.removeArrangedSubview(view)
      view.removeFromSuperview()
    }
    let primary = coordinator?.textPrimaryColor ?? .label
    let accent = coordinator?.accentColor ?? .systemIndigo

    for action in actions {
      var cfg = UIButton.Configuration.plain()
      cfg.imagePlacement = .top
      cfg.imagePadding = 4
      cfg.titleAlignment = .center
      cfg.titleLineBreakMode = .byTruncatingTail
      cfg.contentInsets = NSDirectionalEdgeInsets(top: 6, leading: 2, bottom: 6, trailing: 2)
      let symCfg = UIImage.SymbolConfiguration(pointSize: 18, weight: .medium)
      cfg.image = UIImage(systemName: action.sfSymbol, withConfiguration: symCfg)
      let labelFont = UIFont.systemFont(ofSize: 10.5, weight: .medium)
      let isActive = action.active ?? false
      let isDisabled = action.disabled ?? false
      let fgColor = isActive ? accent : primary
      cfg.baseForegroundColor = fgColor
      cfg.attributedTitle = AttributedString(
        action.label,
        attributes: AttributeContainer([
          .font: labelFont,
          .foregroundColor: fgColor,
        ])
      )

      let actionId = action.id
      let btn = UIButton(configuration: cfg, primaryAction: UIAction { [weak self] _ in
        self?.emitAction(actionId, haptic: true)
      })
      btn.titleLabel?.numberOfLines = 1
      btn.titleLabel?.adjustsFontSizeToFitWidth = true
      btn.titleLabel?.minimumScaleFactor = 0.75
      btn.titleLabel?.lineBreakMode = .byTruncatingTail
      btn.isEnabled = !isDisabled
      btn.alpha = isDisabled ? 0.35 : 1.0
      btn.accessibilityIdentifier = "lantern.reader.action.\(action.id)"
      btn.accessibilityLabel = action.label
      btn.configurationUpdateHandler = { button in
        let highlighted = button.isHighlighted && button.isEnabled
        button.transform = highlighted ? CGAffineTransform(scaleX: 0.94, y: 0.94) : .identity
      }
      stack.addArrangedSubview(btn)
    }
  }

  // MARK: - Visibility & 120 Hz Native Animation

  @MainActor
  private func setChromeVisible(_ visible: Bool, animated: Bool) {
    guard let coordinator = coordinator, let topHost = topBarHost, let bottomHost = bottomTrayHost else {
      return
    }
    let wasVisible = desiredVisible && !topHost.isHidden
    desiredVisible = visible
    visibilityToken += 1
    let token = visibilityToken

    activeAnimator?.stopAnimation(true)
    activeAnimator = nil

    if !visible {
      hideTooltip(animated: false)
    }

    let reduceMotion = UIAccessibility.isReduceMotionEnabled
    let shouldAnimate = animated && (visible != wasVisible)

    if visible {
      isTransitioningOut = false
      coordinator.refreshReaderChromeVisibility(animated: false)
      topHost.isHidden = false
      bottomHost.isHidden = false
      layoutChromeIfNeeded()

      if shouldAnimate {
        topHost.alpha = 0
        bottomHost.alpha = 0
        if !reduceMotion {
          topHost.transform = CGAffineTransform(translationX: 0, y: -10)
          bottomHost.transform = CGAffineTransform(translationX: 0, y: 14)
        } else {
          topHost.transform = .identity
          bottomHost.transform = .identity
        }

        let animator: UIViewPropertyAnimator
        if reduceMotion {
          animator = UIViewPropertyAnimator(duration: 0.14, curve: .easeOut) {
            topHost.alpha = 1
            bottomHost.alpha = 1
          }
        } else {
          let spring = UISpringTimingParameters(dampingRatio: 0.94)
          animator = UIViewPropertyAnimator(duration: 0.24, timingParameters: spring)
          animator.addAnimations {
            topHost.alpha = 1
            bottomHost.alpha = 1
            topHost.transform = .identity
            bottomHost.transform = .identity
          }
        }
        animator.isUserInteractionEnabled = true
        animator.addCompletion { [weak self] _ in
          MainActor.assumeIsolated {
            guard let self = self, self.visibilityToken == token else { return }
            self.activeAnimator = nil
            topHost.alpha = 1
            bottomHost.alpha = 1
            topHost.transform = .identity
            bottomHost.transform = .identity
          }
        }
        activeAnimator = animator
        animator.startAnimation()
      } else {
        topHost.alpha = 1
        bottomHost.alpha = 1
        topHost.transform = .identity
        bottomHost.transform = .identity
      }
    } else {
      if shouldAnimate {
        isTransitioningOut = true
        let animator = UIViewPropertyAnimator(duration: reduceMotion ? 0.14 : 0.18, curve: .easeInOut) {
          topHost.alpha = 0
          bottomHost.alpha = 0
          if !reduceMotion {
            topHost.transform = CGAffineTransform(translationX: 0, y: -8)
            bottomHost.transform = CGAffineTransform(translationX: 0, y: 10)
          }
        }
        animator.addCompletion { [weak self] _ in
          MainActor.assumeIsolated {
            guard let self = self, self.visibilityToken == token, !self.desiredVisible else { return }
            self.activeAnimator = nil
            self.isTransitioningOut = false
            topHost.isHidden = true
            bottomHost.isHidden = true
            topHost.alpha = 1
            bottomHost.alpha = 1
            topHost.transform = .identity
            bottomHost.transform = .identity
            self.coordinator?.refreshReaderChromeVisibility(animated: false)
          }
        }
        activeAnimator = animator
        animator.startAnimation()
      } else {
        isTransitioningOut = false
        topHost.isHidden = true
        bottomHost.isHidden = true
        topHost.alpha = 1
        bottomHost.alpha = 1
        topHost.transform = .identity
        bottomHost.transform = .identity
        coordinator.refreshReaderChromeVisibility(animated: false)
      }
    }
  }

  // MARK: - Layout (iPhone + iPad Regular & Compact Split View)

  @MainActor
  private func layoutChromeIfNeeded() {
    guard let coordinator = coordinator,
      let topHost = topBarHost,
      let bottomHost = bottomTrayHost,
      let tray = trayEffectView
    else { return }

    let bounds = coordinator.readerChromeContainer.bounds
    guard bounds.width > 0, bounds.height > 0 else { return }

    let rootInsets =
      coordinator.rootViewController?.view.safeAreaInsets
      ?? coordinator.readerChromeContainer.safeAreaInsets
    let safeTop = rootInsets.top
    let safeBottom = rootInsets.bottom
    let safeLeft = rootInsets.left
    let safeRight = rootInsets.right
    let isRegular = coordinator.safeAreaBridge.currentSizeClass == "regular"
    let horizontalInset: CGFloat = isRegular ? 20.0 : 12.0

    // 1. Top Bar layout
    let topRowY = max(8.0, safeTop + Self.topBarVerticalPadding)
    let topHostHeight = topRowY + Self.buttonSize + 8.0
    let savedTopTransform = topHost.transform
    topHost.transform = .identity
    topHost.frame = CGRect(x: 0, y: 0, width: bounds.width, height: topHostHeight)
    topHost.transform = savedTopTransform

    let leftEdge = max(horizontalInset, safeLeft + horizontalInset)
    let rightEdge = bounds.width - max(horizontalInset, safeRight + horizontalInset)

    leadingGlassView?.frame = CGRect(
      x: leftEdge,
      y: topRowY,
      width: Self.buttonSize,
      height: Self.buttonSize
    )
    trailingGlassView?.frame = CGRect(
      x: rightEdge - Self.buttonSize,
      y: topRowY,
      width: Self.buttonSize,
      height: Self.buttonSize
    )

    let minTitleX = leftEdge + Self.buttonSize + Self.topBarPillSpacing
    let maxTitleX = rightEdge - Self.buttonSize - Self.topBarPillSpacing
    let availableTitleWidth = max(0, maxTitleX - minTitleX)
    let pillWidth: CGFloat = isRegular
      ? min(availableTitleWidth, Self.ipadTitleMaxWidth)
      : availableTitleWidth
    let pillX: CGFloat = isRegular
      ? round((bounds.width - pillWidth) * 0.5)
      : minTitleX
    let clampedPillX = max(minTitleX, min(pillX, maxTitleX - pillWidth))
    titleGlassView?.frame = CGRect(
      x: clampedPillX,
      y: topRowY,
      width: pillWidth,
      height: Self.buttonSize
    )
    titleGlassView?.isHidden = pillWidth < 64.0

    // 2. Bottom Tray layout
    let showScrubber = !(scrubberView?.isHidden ?? true)
    let topPad: CGFloat = showScrubber ? 12.0 : 8.0
    let scrubberBlockHeight: CGFloat = showScrubber ? Self.scrubberHeight : 0.0
    let bottomPad: CGFloat = 6.0
    let trayHeight = topPad + scrubberBlockHeight + Self.readoutRowHeight + Self.actionsRowHeight + bottomPad

    let bottomMargin = max(12.0, safeBottom + 10.0)
    let tooltipClearance = Self.tooltipHeight + 16.0
    let bottomHostHeight = tooltipClearance + trayHeight + bottomMargin

    let savedBottomTransform = bottomHost.transform
    bottomHost.transform = .identity
    bottomHost.frame = CGRect(
      x: 0,
      y: bounds.height - bottomHostHeight,
      width: bounds.width,
      height: bottomHostHeight
    )
    bottomHost.transform = savedBottomTransform

    let maxTrayAvailable = max(0, bounds.width - leftEdge - (bounds.width - rightEdge))
    let trayWidth: CGFloat = isRegular
      ? min(maxTrayAvailable, Self.ipadTrayMaxWidth)
      : maxTrayAvailable
    let trayX = round((bounds.width - trayWidth) * 0.5)
    tray.frame = CGRect(
      x: trayX,
      y: tooltipClearance,
      width: trayWidth,
      height: trayHeight
    )

    var cursorY = topPad
    if showScrubber, let scrubber = scrubberView {
      scrubber.frame = CGRect(
        x: 16.0,
        y: cursorY,
        width: max(0, trayWidth - 32.0),
        height: Self.scrubberHeight
      )
      cursorY += Self.scrubberHeight
    }

    if let readoutRow = readoutRowView {
      readoutRow.frame = CGRect(
        x: 8.0,
        y: cursorY,
        width: max(0, trayWidth - 16.0),
        height: Self.readoutRowHeight
      )
      if let zoomStack = pdfZoomStack, !zoomStack.isHidden {
        let zoomSize = zoomStack.systemLayoutSizeFitting(UIView.layoutFittingCompressedSize)
        zoomStack.frame = CGRect(
          x: readoutRow.bounds.width - zoomSize.width - 4.0,
          y: round((readoutRow.bounds.height - zoomSize.height) * 0.5),
          width: zoomSize.width,
          height: zoomSize.height
        )
      }
      if let rBtn = readoutButton {
        let fitSize = rBtn.sizeThatFits(CGSize(width: readoutRow.bounds.width, height: readoutRow.bounds.height))
        let btnWidth = min(readoutRow.bounds.width, max(88.0, ceil(fitSize.width)))
        rBtn.frame = CGRect(
          x: round((readoutRow.bounds.width - btnWidth) * 0.5),
          y: 0,
          width: btnWidth,
          height: readoutRow.bounds.height
        )
      }
      cursorY += Self.readoutRowHeight
    }

    actionsStack?.frame = CGRect(
      x: 6.0,
      y: cursorY,
      width: max(0, trayWidth - 12.0),
      height: Self.actionsRowHeight
    )
  }

  // MARK: - Scrubber 120 Hz Drag & Tooltip

  @MainActor
  private func handleScrubberDragBegin(_ value: Float) {
    tickHaptic.prepare()
    let frac = Double(value)
    lastDragTickIndex = tickIndex(for: frac)
    updateTooltip(for: frac)
    showTooltip()
  }

  @MainActor
  private func handleScrubberDragChange(_ value: Float) {
    let frac = Double(value)
    let nextTickIndex = tickIndex(for: frac)
    if nextTickIndex >= 0, lastDragTickIndex >= 0, nextTickIndex != lastDragTickIndex {
      tickHaptic.selectionChanged()
      tickHaptic.prepare()
    }
    lastDragTickIndex = nextTickIndex
    updateTooltip(for: frac)
  }

  @MainActor
  private func handleScrubberDragCommit(_ value: Float) {
    let frac = max(0.0, min(1.0, Double(value)))
    lastDragTickIndex = -1
    hideTooltip(animated: true)
    emitScrubberCommit(fraction: frac)
  }

  @MainActor
  private func handleScrubberDragCancel() {
    lastDragTickIndex = -1
    hideTooltip(animated: true)
    scrubberView?.updateProgress(lastSyncedProgress)
  }

  @MainActor
  private func tickIndex(for fraction: Double) -> Int {
    guard let ticks = currentArgs?.scrubberTicks, !ticks.isEmpty else { return -1 }
    var matched = 0
    for (idx, tick) in ticks.enumerated() {
      if tick.fraction <= fraction + 1e-6 {
        matched = idx
      } else {
        break
      }
    }
    return matched
  }

  @MainActor
  private func updateTooltip(for fraction: Double) {
    guard let bottomHost = bottomTrayHost,
      let tray = trayEffectView,
      let scrubber = scrubberView,
      let tooltip = tooltipEffectView,
      let label = tooltipLabel
    else { return }

    let percent = Int((max(0.0, min(1.0, fraction)) * 100.0).rounded())
    let ticks = currentArgs?.scrubberTicks ?? []
    let idx = tickIndex(for: fraction)
    if idx >= 0, idx < ticks.count, !ticks[idx].label.isEmpty {
      label.text = "\(ticks[idx].label) · \(percent)%"
    } else {
      label.text = "\(percent)%"
    }

    let maxWidth = max(120.0, tray.frame.width - 24.0)
    let textSize = label.sizeThatFits(CGSize(width: maxWidth - 24.0, height: Self.tooltipHeight))
    let pillWidth = min(maxWidth, max(56.0, ceil(textSize.width) + 24.0))
    let centerX = scrubber.thumbCenterX(in: bottomHost)
    let minX = tray.frame.minX + 8.0
    let maxX = max(minX, tray.frame.maxX - pillWidth - 8.0)
    let x = max(minX, min(centerX - pillWidth * 0.5, maxX))
    let y = max(0, tray.frame.minY - Self.tooltipHeight - 10.0)
    tooltip.frame = CGRect(x: round(x), y: round(y), width: pillWidth, height: Self.tooltipHeight)
  }

  @MainActor
  private func showTooltip() {
    guard let tooltip = tooltipEffectView else { return }
    tooltip.isHidden = false
    UIView.animate(withDuration: 0.12, delay: 0, options: [.beginFromCurrentState]) {
      tooltip.alpha = 1
    }
  }

  @MainActor
  private func hideTooltip(animated: Bool) {
    guard let tooltip = tooltipEffectView, !tooltip.isHidden else { return }
    if animated {
      UIView.animate(
        withDuration: 0.14,
        delay: 0,
        options: [.beginFromCurrentState],
        animations: { tooltip.alpha = 0 },
        completion: { _ in
          if tooltip.alpha < 0.05 {
            tooltip.isHidden = true
          }
        }
      )
    } else {
      tooltip.alpha = 0
      tooltip.isHidden = true
    }
  }

  // MARK: - Appearance & Glass Tier Refresh

  @MainActor
  private func refreshAppearance() {
    guard let coordinator = coordinator else { return }
    let tier = GlassSurface.currentTier()
    let borderAlpha: CGFloat = (tier == .tierA) ? 0.0 : 0.35
    let borderWidth: CGFloat = (tier == .tierA) ? 0.0 : 0.5

    if let leading = leadingGlassView {
      GlassSurface.applyContainerEffect(to: leading, spacing: Self.topBarPillSpacing)
    }
    if let trailing = trailingGlassView {
      GlassSurface.applyContainerEffect(to: trailing, spacing: Self.topBarPillSpacing)
    }
    if let title = titleGlassView {
      GlassSurface.applyEffect(
        to: title,
        style: .regular,
        interactive: false,
        surfaceColor: coordinator.surfaceColor
      )
      title.layer.borderColor = UIColor.separator.withAlphaComponent(borderAlpha).cgColor
      title.layer.borderWidth = borderWidth
    }
    if let tray = trayEffectView {
      GlassSurface.applyEffect(
        to: tray,
        style: .regular,
        interactive: true,
        surfaceColor: coordinator.surfaceColor
      )
      tray.layer.borderColor = UIColor.separator.withAlphaComponent(borderAlpha).cgColor
      tray.layer.borderWidth = borderWidth
    }
    if let tooltip = tooltipEffectView {
      GlassSurface.applyEffect(
        to: tooltip,
        style: .regular,
        interactive: false,
        surfaceColor: coordinator.surfaceColor
      )
      tooltip.layer.borderColor = UIColor.separator.withAlphaComponent(borderAlpha).cgColor
      tooltip.layer.borderWidth = borderWidth
    }

    if let backBtn = backButton {
      var cfg = GlassSurface.buttonConfiguration(prominent: false, accentColor: coordinator.accentColor)
      cfg.cornerStyle = .capsule
      cfg.contentInsets = .zero
      cfg.image = UIImage(
        systemName: "chevron.backward",
        withConfiguration: UIImage.SymbolConfiguration(pointSize: 17, weight: .semibold)
      )
      cfg.baseForegroundColor = coordinator.textPrimaryColor
      backBtn.configuration = cfg
    }

    if let aiBtn = aiButton {
      var cfg = GlassSurface.buttonConfiguration(prominent: false, accentColor: coordinator.accentColor)
      cfg.cornerStyle = .capsule
      cfg.contentInsets = .zero
      cfg.image = LanternGlyphs.aiMarkImage(pointSize: 20, strokeWeight: 1.55)
      cfg.baseForegroundColor = (currentArgs?.aiActive == true)
        ? coordinator.accentColor
        : coordinator.textPrimaryColor
      aiBtn.configuration = cfg
    }

    bookTitleLabel?.textColor = coordinator.textPrimaryColor
    locationSubtitleLabel?.textColor = .secondaryLabel
    tooltipLabel?.textColor = coordinator.textPrimaryColor
    scrubberView?.updateColors(accent: coordinator.accentColor, muted: .secondaryLabel)

    if !renderedActions.isEmpty {
      rebuildActionButtons(renderedActions)
    }
    if let args = currentArgs {
      updateReadoutButton(
        text: args.readoutText ?? "",
        interactive: args.readoutInteractive ?? false,
        accessibilityLabel: args.readoutAccessibilityLabel ?? ""
      )
    }
  }

  // MARK: - Helpers & Events

  @MainActor
  private func makeCircleButton(
    accessibilityId: String,
    accessibilityLabel: String,
    image: UIImage?,
    tint: UIColor,
    onTap: @escaping () -> Void
  ) -> UIButton {
    var cfg = GlassSurface.buttonConfiguration(prominent: false, accentColor: coordinator?.accentColor)
    cfg.cornerStyle = .capsule
    cfg.contentInsets = .zero
    cfg.image = image
    cfg.baseForegroundColor = tint

    let btn = UIButton(configuration: cfg, primaryAction: UIAction { _ in onTap() })
    btn.accessibilityIdentifier = accessibilityId
    btn.accessibilityLabel = accessibilityLabel
    return btn
  }

  @MainActor
  private func makeSmallPdfZoomButton(
    symbol: String,
    accessibilityId: String,
    onTap: @escaping () -> Void
  ) -> UIButton {
    var cfg = UIButton.Configuration.plain()
    cfg.contentInsets = NSDirectionalEdgeInsets(top: 4, leading: 6, bottom: 4, trailing: 6)
    cfg.image = UIImage(
      systemName: symbol,
      withConfiguration: UIImage.SymbolConfiguration(pointSize: 12, weight: .semibold)
    )
    cfg.baseForegroundColor = .secondaryLabel
    let btn = UIButton(configuration: cfg, primaryAction: UIAction { _ in onTap() })
    btn.accessibilityIdentifier = accessibilityId
    return btn
  }

  @MainActor
  private func emitAction(_ actionId: String, haptic: Bool) {
    if haptic {
      let generator = UIImpactFeedbackGenerator(style: .light)
      generator.impactOccurred()
    }
    guard let plugin = coordinator?.plugin else { return }
    do {
      try plugin.trigger("readerChromeAction", data: ReaderChromeActionEvent(actionId: actionId))
    } catch {
      // Non-fatal: plugin listeners may not be attached yet.
    }
  }

  @MainActor
  private func emitScrubberCommit(fraction: Double) {
    guard let plugin = coordinator?.plugin else { return }
    do {
      try plugin.trigger("readerScrubberCommit", data: ReaderScrubberCommitEvent(fraction: fraction))
    } catch {
      // Non-fatal.
    }
  }

  // MARK: - Inspection Snapshots

  @MainActor
  private func topBarSnapshot(in rootView: UIView) -> NativeChromeBarSnapshot {
    guard let coordinator = coordinator, let host = topBarHost else { return .hidden }
    let containerOpacity = Double(
      coordinator.readerChromeContainer.layer.presentation()?.opacity
        ?? coordinator.readerChromeContainer.layer.opacity
    )
    let effectiveAlpha = Double(host.alpha) * containerOpacity
    let visible =
      coordinator.isReaderMode
      && desiredVisible
      && !coordinator.overlayView.isHidden
      && !coordinator.readerChromeContainer.isHidden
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

  @MainActor
  private func bottomBarSnapshot(in rootView: UIView) -> NativeChromeBarSnapshot {
    guard let coordinator = coordinator, let host = bottomTrayHost, let tray = trayEffectView else {
      return .hidden
    }
    let containerOpacity = Double(
      coordinator.readerChromeContainer.layer.presentation()?.opacity
        ?? coordinator.readerChromeContainer.layer.opacity
    )
    let effectiveAlpha = Double(host.alpha) * containerOpacity
    let visible =
      coordinator.isReaderMode
      && desiredVisible
      && !coordinator.overlayView.isHidden
      && !coordinator.readerChromeContainer.isHidden
      && !host.isHidden
      && effectiveAlpha > 0.01
    let frame = tray.convert(tray.bounds, to: rootView)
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

// MARK: - LanternIOSPlugin Reader Chrome Command Extension

extension LanternIOSPlugin {
  @objc public func syncReaderChrome(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SyncReaderChromeArgs.self)
    DispatchQueue.main.async { [weak self] in
      MainActor.assumeIsolated {
        guard let self = self else {
          invoke.resolve()
          return
        }
        if let module = self.coordinator.module(named: "NativeReaderChromeModule")
          as? NativeReaderChromeModule
        {
          module.apply(args)
        }
        invoke.resolve()
      }
    }
  }
}
