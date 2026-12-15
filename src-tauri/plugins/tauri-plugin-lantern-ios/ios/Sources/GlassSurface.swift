// Three-tier iOS glass material & accessibility adapter.
//
// Tier A (iOS 26.0+, Reduce Transparency off): native Liquid Glass (`UIGlassEffect`,
// `UIGlassContainerEffect`, `UIButton.Configuration.glass()` / `.prominentGlass()`).
// Tier B (iOS 18.0–25.x, Reduce Transparency off): `UIBlurEffect(.systemChromeMaterial)`.
// Tier C (iOS 15–17 or Reduce Transparency on): opaque paper-like surface.
//
// Compiler-guard & fallback design inspired by `tauri-plugin-liquid-glass`
// (https://github.com/hkandala/tauri-plugin-liquid-glass, MIT License).

import UIKit

public enum GlassTier: String {
  case tierA = "liquidGlass"
  case tierB = "systemMaterial"
  case tierC = "opaque"
}

public enum GlassSurfaceStyle {
  case regular
  case clear
  case prominent
}

@MainActor
public enum GlassSurface {
  /// Active material tier accounting for OS version, SDK compiler, and
  /// `UIAccessibility.isReduceTransparencyEnabled`.
  public static func currentTier() -> GlassTier {
    if UIAccessibility.isReduceTransparencyEnabled {
      return .tierC
    }
    #if compiler(>=6.2)
      if #available(iOS 26.0, *) {
        return .tierA
      }
    #endif
    if #available(iOS 18.0, *) {
      return .tierB
    }
    return .tierC
  }

  public static var isLiquidGlassActive: Bool {
    currentTier() == .tierA
  }

  public static func makeEffectView(
    style: GlassSurfaceStyle = .regular,
    interactive: Bool = true,
    cornerRadius: CGFloat = 0,
    surfaceColor: UIColor? = nil,
    tintColor: UIColor? = nil
  ) -> UIVisualEffectView {
    let view = UIVisualEffectView(effect: nil)
    if cornerRadius > 0 {
      view.layer.cornerRadius = cornerRadius
      view.layer.cornerCurve = .continuous
      view.clipsToBounds = true
    }
    applyEffect(
      to: view,
      style: style,
      interactive: interactive,
      surfaceColor: surfaceColor,
      tintColor: tintColor
    )
    return view
  }

  public static func applyEffect(
    to view: UIVisualEffectView,
    style: GlassSurfaceStyle = .regular,
    interactive: Bool = true,
    surfaceColor: UIColor? = nil,
    tintColor: UIColor? = nil
  ) {
    switch currentTier() {
    case .tierA:
      #if compiler(>=6.2)
        if #available(iOS 26.0, *) {
          let effectStyle: UIGlassEffect.Style = (style == .clear) ? .clear : .regular
          let glass = UIGlassEffect(style: effectStyle)
          glass.isInteractive = interactive
          if let tintColor = tintColor, style == .prominent {
            glass.tintColor = tintColor
          }
          view.effect = glass
          view.backgroundColor = .clear
          return
        }
      #endif
      fallthrough
    case .tierB:
      view.effect = UIBlurEffect(style: .systemChromeMaterial)
      view.backgroundColor = .clear
    case .tierC:
      view.effect = nil
      view.backgroundColor = surfaceColor ?? .systemBackground
    }
  }

  /// Creates a Liquid Glass container effect view (`UIGlassContainerEffect`)
  /// for grouped floating buttons on iOS 26+, falling back cleanly on earlier OSes.
  public static func makeContainerView(
    spacing: CGFloat = 8,
    surfaceColor: UIColor? = nil
  ) -> UIVisualEffectView {
    let view = UIVisualEffectView(effect: nil)
    applyContainerEffect(to: view, spacing: spacing, surfaceColor: surfaceColor)
    return view
  }

  public static func applyContainerEffect(
    to view: UIVisualEffectView,
    spacing: CGFloat = 8,
    surfaceColor: UIColor? = nil
  ) {
    switch currentTier() {
    case .tierA:
      #if compiler(>=6.2)
        if #available(iOS 26.0, *) {
          let container = UIGlassContainerEffect()
          container.spacing = spacing
          view.effect = container
          view.backgroundColor = .clear
          return
        }
      #endif
      fallthrough
    case .tierB:
      view.effect = nil
      view.backgroundColor = .clear
    case .tierC:
      view.effect = nil
      view.backgroundColor = surfaceColor ?? .clear
    }
  }

  /// Returns a `UIButton.Configuration` matching the active glass tier.
  public static func buttonConfiguration(
    prominent: Bool = false,
    accentColor: UIColor? = nil
  ) -> UIButton.Configuration {
    switch currentTier() {
    case .tierA:
      #if compiler(>=6.2)
        if #available(iOS 26.0, *) {
          var config = prominent
            ? UIButton.Configuration.prominentGlass()
            : UIButton.Configuration.glass()
          if let accentColor = accentColor, prominent {
            config.baseBackgroundColor = accentColor
          }
          return config
        }
      #endif
      fallthrough
    case .tierB, .tierC:
      var config = prominent
        ? UIButton.Configuration.filled()
        : UIButton.Configuration.tinted()
      if let accentColor = accentColor, prominent {
        config.baseBackgroundColor = accentColor
      }
      return config
    }
  }

  /// Parses `#RGB`, `#RRGGBB`, or `#RRGGBBAA` hex color strings.
  public static func color(fromHex hex: String) -> UIColor? {
    var trimmed = hex.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.hasPrefix("#") {
      trimmed.removeFirst()
    }
    var value: UInt64 = 0
    guard Scanner(string: trimmed).scanHexInt64(&value) else { return nil }
    switch trimmed.count {
    case 6:
      let r = CGFloat((value & 0xFF0000) >> 16) / 255.0
      let g = CGFloat((value & 0x00FF00) >> 8) / 255.0
      let b = CGFloat(value & 0x0000FF) / 255.0
      return UIColor(red: r, green: g, blue: b, alpha: 1.0)
    case 8:
      let r = CGFloat((value & 0xFF000000) >> 24) / 255.0
      let g = CGFloat((value & 0x00FF0000) >> 16) / 255.0
      let b = CGFloat((value & 0x0000FF00) >> 8) / 255.0
      let a = CGFloat(value & 0x000000FF) / 255.0
      return UIColor(red: r, green: g, blue: b, alpha: a)
    case 3:
      let r = CGFloat((value & 0xF00) >> 8) / 15.0
      let g = CGFloat((value & 0x0F0) >> 4) / 15.0
      let b = CGFloat(value & 0x00F) / 15.0
      return UIColor(red: r, green: g, blue: b, alpha: 1.0)
    default:
      return nil
    }
  }
}
