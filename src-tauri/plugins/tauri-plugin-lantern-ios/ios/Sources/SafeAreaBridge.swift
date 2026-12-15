// Safe area, full-bleed WKWebView, sizeClass (iPad Split View), keyboard, and
// Reduce Transparency observer bridge.
//
// Safe-area & edge-to-edge observation patterns inspired by:
// - `tauri-plugin-safe-area-insets` (https://github.com/ronickg/tauri-plugin-safe-area-insets, MIT/Apache-2.0)
// - `tauri-plugin-edge-to-edge` (https://github.com/1600822305/tauri-plugin-edge-to-edge, MIT)

import UIKit
import WebKit

public struct NativeChromeRect: Encodable, Equatable {
  public let x: Double
  public let y: Double
  public let width: Double
  public let height: Double

  public static let zero = NativeChromeRect(x: 0, y: 0, width: 0, height: 0)
}

public struct NativeChromeBarSnapshot: Encodable, Equatable {
  public let visible: Bool
  public let alpha: Double
  public let height: Double
  public let frame: NativeChromeRect

  public static let hidden = NativeChromeBarSnapshot(
    visible: false,
    alpha: 0,
    height: 0,
    frame: .zero
  )
}

public struct NativeChromeMetrics: Encodable, Equatable {
  public let safeTop: Double
  public let safeRight: Double
  public let safeBottom: Double
  public let safeLeft: Double
  public let topBarClearance: Double
  public let tabBarClearance: Double
  public let toolbarClearance: Double
  public let ipadTopBarClearance: Double
  public let settingsTopBarClearance: Double
  public let keyboardHeight: Double
  public let sizeClass: String
  public let liquidGlassActive: Bool
  public let reduceTransparency: Bool
  public let glassTier: String
}

@MainActor
public final class SafeAreaBridge {
  private weak var coordinator: NativeChromeCoordinator?
  private weak var rootView: UIView?
  private var observers: [NSObjectProtocol] = []
  private var currentKeyboardHeight: CGFloat = 0
  private var lastEmitted: NativeChromeMetrics?
  private var lastSizeClass: String = "compact"

  public var keyboardHeight: CGFloat { currentKeyboardHeight }
  public var isKeyboardVisible: Bool { currentKeyboardHeight > 1 }
  public var currentSizeClass: String { lastSizeClass }

  public init() {}

  public func attach(
    webview: WKWebView,
    rootView: UIView,
    coordinator: NativeChromeCoordinator
  ) {
    detach()
    self.rootView = rootView
    self.coordinator = coordinator

    // Full-bleed WKWebView so scrolled content passes beneath Liquid Glass bars.
    webview.scrollView.contentInsetAdjustmentBehavior = .never
    if #available(iOS 15.0, *) {
      webview.scrollView.automaticallyAdjustsScrollIndicatorInsets = false
    }

    let nc = NotificationCenter.default
    observers.append(
      nc.addObserver(
        forName: UIResponder.keyboardWillShowNotification,
        object: nil,
        queue: .main
      ) { [weak self] note in
        Task { @MainActor in self?.handleKeyboardNotification(note, hiding: false) }
      }
    )
    observers.append(
      nc.addObserver(
        forName: UIResponder.keyboardWillChangeFrameNotification,
        object: nil,
        queue: .main
      ) { [weak self] note in
        Task { @MainActor in self?.handleKeyboardNotification(note, hiding: false) }
      }
    )
    observers.append(
      nc.addObserver(
        forName: UIResponder.keyboardWillHideNotification,
        object: nil,
        queue: .main
      ) { [weak self] note in
        Task { @MainActor in self?.handleKeyboardNotification(note, hiding: true) }
      }
    )
    observers.append(
      nc.addObserver(
        forName: UIAccessibility.reduceTransparencyStatusDidChangeNotification,
        object: nil,
        queue: .main
      ) { [weak self] _ in
        Task { @MainActor in
          guard let self = self else { return }
          self.coordinator?.handleReduceTransparencyChange(UIAccessibility.isReduceTransparencyEnabled)
          self.publishMetrics(force: true)
        }
      }
    )

    lastSizeClass = resolveSizeClass(for: rootView)
    publishMetrics(force: true)
  }

  public func detach() {
    let nc = NotificationCenter.default
    for token in observers {
      nc.removeObserver(token)
    }
    observers.removeAll()
  }

  public func snapshot() -> NativeChromeMetrics {
    guard let rootView = rootView, let coordinator = coordinator else {
      return NativeChromeMetrics(
        safeTop: 0,
        safeRight: 0,
        safeBottom: 0,
        safeLeft: 0,
        topBarClearance: 0,
        tabBarClearance: 0,
        toolbarClearance: 0,
        ipadTopBarClearance: 0,
        settingsTopBarClearance: 0,
        keyboardHeight: 0,
        sizeClass: lastSizeClass,
        liquidGlassActive: GlassSurface.isLiquidGlassActive,
        reduceTransparency: UIAccessibility.isReduceTransparencyEnabled,
        glassTier: GlassSurface.currentTier().rawValue
      )
    }

    let insets = rootView.safeAreaInsets
    let sizeClass = resolveSizeClass(for: rootView)
    let isReader = coordinator.isReaderMode
    let effectiveSafeBottom = isKeyboardVisible ? 0.0 : Double(insets.bottom)
    let clearances = isReader ? NativeClearances.zero : coordinator.measureClearances(in: rootView)

    return NativeChromeMetrics(
      safeTop: Double(insets.top),
      safeRight: Double(insets.right),
      safeBottom: effectiveSafeBottom,
      safeLeft: Double(insets.left),
      topBarClearance: Double(clearances.topBar),
      tabBarClearance: Double(clearances.tabBar),
      toolbarClearance: Double(clearances.toolbar),
      ipadTopBarClearance: Double(clearances.ipadTopBar),
      settingsTopBarClearance: Double(clearances.settingsTopBar),
      keyboardHeight: Double(currentKeyboardHeight),
      sizeClass: sizeClass,
      liquidGlassActive: GlassSurface.isLiquidGlassActive,
      reduceTransparency: UIAccessibility.isReduceTransparencyEnabled,
      glassTier: GlassSurface.currentTier().rawValue
    )
  }

  public func publishMetrics(force: Bool = false) {
    guard let rootView = rootView else { return }
    let nextSizeClass = resolveSizeClass(for: rootView)
    if nextSizeClass != lastSizeClass {
      lastSizeClass = nextSizeClass
      coordinator?.handleSizeClassChange(nextSizeClass)
    }
    let metrics = snapshot()
    if !force, metrics == lastEmitted {
      return
    }
    lastEmitted = metrics
    coordinator?.emitInsetsChange(metrics)
  }

  private func resolveSizeClass(for rootView: UIView) -> String {
    rootView.traitCollection.horizontalSizeClass == .regular ? "regular" : "compact"
  }

  private func handleKeyboardNotification(_ notification: Notification, hiding: Bool) {
    guard let rootView = rootView else { return }
    let nextHeight: CGFloat
    if hiding {
      nextHeight = 0
    } else if let endFrameValue = notification.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue {
      let endFrame = rootView.convert(endFrameValue.cgRectValue, from: nil)
      let overlap = rootView.bounds.intersection(endFrame)
      nextHeight = overlap.isNull ? 0 : max(0, overlap.height)
    } else {
      nextHeight = 0
    }

    if abs(nextHeight - currentKeyboardHeight) < 0.5 {
      return
    }
    currentKeyboardHeight = nextHeight
    coordinator?.handleKeyboardChange(height: nextHeight, visible: nextHeight > 1)
    publishMetrics(force: false)
  }
}

public struct NativeClearances {
  public let topBar: CGFloat
  public let tabBar: CGFloat
  public let toolbar: CGFloat
  public let ipadTopBar: CGFloat
  public let settingsTopBar: CGFloat

  public static let zero = NativeClearances(
    topBar: 0,
    tabBar: 0,
    toolbar: 0,
    ipadTopBar: 0,
    settingsTopBar: 0
  )
}
