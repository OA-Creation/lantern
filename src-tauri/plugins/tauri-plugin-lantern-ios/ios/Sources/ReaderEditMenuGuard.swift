// Suppresses iOS's native WKWebView text-selection edit menu (`Copy` /
// `Look Up` / `Translate` / `>`) while reading prose in `/reader/*`, so
// Lantern's own lookup card / selection menu is the sole menu shown and never
// gets covered by UIKit's `UIEditMenuInteraction`.
//
// Scope invariants:
// - Active only when `coordinator.isReaderMode` is true (`chromeMode == "reader"`).
// - Only mutates `UIMenuSystem.context` (never `UIMenuSystem.main`, preserving
//   iPad hardware-keyboard menu bar shortcuts).
// - Preserves the system edit menu for editable inputs (`<input>`, `<textarea>`,
//   `[contenteditable]`) via software-keyboard visibility plus standard edit
//   action capability checks (`cut:`, `paste:`, `pasteAndMatchStyle:`, `delete:`).
// - Preserves native text selection and selection drag handles (`UITextInteraction`
//   and `-webkit-user-select` stay untouched).
// - Uses strictly public UIKit / WebKit APIs (`UIResponder.buildMenu(with:)`,
//   `UIMenuSystem.context`, `UIResponderStandardEditActions`).

import ObjectiveC.runtime
import UIKit
import WebKit

private final class WeakEditMenuCoordinatorBox: NSObject {
  weak var coordinator: NativeChromeCoordinator?

  init(_ coordinator: NativeChromeCoordinator) {
    self.coordinator = coordinator
  }
}

private var lanternEditMenuCoordinatorKey: UInt8 = 0

extension WKWebView {
  fileprivate var lanternEditMenuCoordinator: NativeChromeCoordinator? {
    get {
      let box = objc_getAssociatedObject(self, &lanternEditMenuCoordinatorKey) as? WeakEditMenuCoordinatorBox
      return box?.coordinator
    }
    set {
      let box = newValue.map { WeakEditMenuCoordinatorBox($0) }
      objc_setAssociatedObject(
        self,
        &lanternEditMenuCoordinatorKey,
        box,
        .OBJC_ASSOCIATION_RETAIN_NONATOMIC
      )
    }
  }

  @objc fileprivate func lantern_buildMenu(with builder: UIMenuBuilder) {
    // Calls the original `WKWebView.buildMenu(with:)` implementation after swizzling.
    self.lantern_buildMenu(with: builder)

    guard builder.system == UIMenuSystem.context else { return }
    guard let coordinator = lanternEditMenuCoordinator else { return }
    guard ReaderEditMenuGuard.shouldSuppressContextMenu(for: self, coordinator: coordinator) else {
      return
    }
    builder.replaceChildren(ofMenu: .root) { _ in [] }
  }
}

@MainActor
public final class ReaderEditMenuGuard: NSObject {
  private static var hasSwizzledBuildMenu = false

  private weak var webview: WKWebView?
  private weak var coordinator: NativeChromeCoordinator?
  private var legacyMenuObserver: NSObjectProtocol?

  public override init() {
    super.init()
  }

  public func attach(webview: WKWebView, coordinator: NativeChromeCoordinator) {
    detach()
    self.webview = webview
    self.coordinator = coordinator

    Self.installBuildMenuHookIfNeeded()
    webview.lanternEditMenuCoordinator = coordinator

    if #available(iOS 16.0, *) {
      // iOS 16+ presents WKWebView's selection menu through UIEditMenuInteraction,
      // which builds its actions via `UIMenuSystem.context` -> `buildMenu(with:)`.
      UIMenuSystem.context.setNeedsRebuild()
    } else {
      // iOS 15 fallback: UIMenuController does not consult `buildMenu(with:)`.
      legacyMenuObserver = NotificationCenter.default.addObserver(
        forName: UIMenuController.willShowMenuNotification,
        object: nil,
        queue: .main
      ) { [weak self] _ in
        Task { @MainActor in
          guard let self = self,
                let webview = self.webview,
                let coordinator = self.coordinator
          else { return }
          if Self.shouldSuppressContextMenu(for: webview, coordinator: coordinator) {
            UIMenuController.shared.hideMenu()
          }
        }
      }
    }
  }

  public func detach() {
    if let observer = legacyMenuObserver {
      NotificationCenter.default.removeObserver(observer)
      legacyMenuObserver = nil
    }
    webview?.lanternEditMenuCoordinator = nil
    webview = nil
    coordinator = nil
  }

  /// Forces UIKit to re-run `buildMenu(with:)` when reader mode or keyboard
  /// state changes, so a cached context menu never leaks across states.
  public func invalidateContextMenu() {
    UIMenuSystem.context.setNeedsRebuild()
  }

  public static func shouldSuppressContextMenu(
    for webview: WKWebView,
    coordinator: NativeChromeCoordinator
  ) -> Bool {
    guard coordinator.isReaderMode else { return false }
    if coordinator.safeAreaBridge.isKeyboardVisible {
      return false
    }
    if let responder = findFirstResponder(in: webview),
       responderSupportsEditableActions(responder)
    {
      return false
    }
    return true
  }

  private static func installBuildMenuHookIfNeeded() {
    guard !hasSwizzledBuildMenu else { return }
    hasSwizzledBuildMenu = true

    let originalSelector = #selector(UIResponder.buildMenu(with:))
    let swizzledSelector = #selector(WKWebView.lantern_buildMenu(with:))
    guard
      let originalMethod = class_getInstanceMethod(WKWebView.self, originalSelector),
      let swizzledMethod = class_getInstanceMethod(WKWebView.self, swizzledSelector)
    else {
      return
    }

    // Add `buildMenu(with:)` directly onto `WKWebView` if it is currently
    // inherited from `UIResponder`, so `UIResponder` itself is never mutated.
    let didAdd = class_addMethod(
      WKWebView.self,
      originalSelector,
      method_getImplementation(swizzledMethod),
      method_getTypeEncoding(swizzledMethod)
    )
    if didAdd {
      class_replaceMethod(
        WKWebView.self,
        swizzledSelector,
        method_getImplementation(originalMethod),
        method_getTypeEncoding(originalMethod)
      )
    } else {
      method_exchangeImplementations(originalMethod, swizzledMethod)
    }
  }

  private static func findFirstResponder(in view: UIView) -> UIView? {
    if view.isFirstResponder { return view }
    for subview in view.subviews {
      if let found = findFirstResponder(in: subview) {
        return found
      }
    }
    return nil
  }

  private static func responderSupportsEditableActions(_ responder: UIResponder) -> Bool {
    let editableSelectors: [Selector] = [
      #selector(UIResponderStandardEditActions.cut(_:)),
      #selector(UIResponderStandardEditActions.paste(_:)),
      #selector(UIResponderStandardEditActions.pasteAndMatchStyle(_:)),
      #selector(UIResponderStandardEditActions.delete(_:)),
    ]
    for selector in editableSelectors {
      if responder.canPerformAction(selector, withSender: nil) {
        return true
      }
    }
    return false
  }
}
