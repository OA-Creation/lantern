// Native iOS / iPadOS system share sheet (`UIActivityViewController`) bridge
// for sharing selected prose from the reader selection menu.
//
// Invariants:
// - Allowed in reader mode (unlike N3 glass context menus).
// - Unaffected by `ReaderEditMenuGuard`, which only suppresses WKWebView's
//   `UIMenuSystem.context` edit menu.
// - On iPad, always configures `popoverPresentationController.sourceView` and
//   `sourceRect` (converted from WKWebView CSS coordinates and clamped inside
//   the presenter's bounds) so presentation never crashes.

import Tauri
import UIKit
import WebKit

private struct ShareRectArgs: Decodable {
  let x: Double
  let y: Double
  let width: Double
  let height: Double
}

private struct PresentShareSheetArgs: Decodable {
  let text: String
  let anchorRect: ShareRectArgs?
}

@MainActor
private enum NativeSharePresenter {
  static func present(
    text: String,
    anchorRect: ShareRectArgs?,
    coordinator: NativeChromeCoordinator,
    webview: WKWebView?
  ) {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    guard let presenter = resolveTopPresenter(from: coordinator.rootViewController) else { return }
    if presenter is UIActivityViewController { return }

    let activityVC = UIActivityViewController(activityItems: [trimmed], applicationActivities: nil)
    activityVC.overrideUserInterfaceStyle = (coordinator.themeScheme == "dark") ? .dark : .light

    if let popover = activityVC.popoverPresentationController {
      let hostView = presenter.view ?? webview
      if let hostView = hostView {
        popover.sourceView = hostView
        popover.sourceRect = resolvePopoverRect(anchorRect, webview: webview, in: hostView)
        popover.permittedArrowDirections = [.any]
      }
    }

    presenter.present(activityVC, animated: true)
  }

  private static func resolveTopPresenter(from root: UIViewController?) -> UIViewController? {
    guard var top = root else { return nil }
    while let presented = top.presentedViewController, !presented.isBeingDismissed {
      top = presented
    }
    return top
  }

  private static func resolvePopoverRect(
    _ rect: ShareRectArgs?,
    webview: WKWebView?,
    in hostView: UIView
  ) -> CGRect {
    let bounds = hostView.bounds
    guard let rect = rect,
          rect.x.isFinite, rect.y.isFinite, rect.width.isFinite, rect.height.isFinite
    else {
      return CGRect(x: bounds.midX, y: bounds.midY, width: 1, height: 1)
    }
    let raw = CGRect(
      x: rect.x,
      y: rect.y,
      width: max(1, rect.width),
      height: max(1, rect.height)
    )
    let converted: CGRect
    if let webview = webview, webview.window != nil, webview.window === hostView.window {
      converted = webview.convert(raw, to: hostView)
    } else {
      converted = raw
    }
    guard !bounds.isEmpty else { return converted }
    let margin: CGFloat = 8
    let maxW = max(1, bounds.width - margin * 2)
    let maxH = max(1, bounds.height - margin * 2)
    let width = min(max(1, converted.width), maxW)
    let height = min(max(1, converted.height), maxH)
    let x = min(max(margin, converted.origin.x), max(margin, bounds.width - width - margin))
    let y = min(max(margin, converted.origin.y), max(margin, bounds.height - height - margin))
    return CGRect(x: x, y: y, width: width, height: height)
  }
}

extension LanternIOSPlugin {
  @objc public func presentShareSheet(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(PresentShareSheetArgs.self)
    DispatchQueue.main.async { [weak self] in
      MainActor.assumeIsolated {
        guard let self = self else {
          invoke.reject("LanternIOSPlugin deallocated")
          return
        }
        NativeSharePresenter.present(
          text: args.text,
          anchorRect: args.anchorRect,
          coordinator: self.coordinator,
          webview: self.webview
        )
        invoke.resolve()
      }
    }
  }
}
