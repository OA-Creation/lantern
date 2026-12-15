// Tauri 2.13 iOS plugin entrypoint for Lantern's native UIKit & Liquid Glass chrome.
//
// Constraints enforced here:
// 1. Every Tauri plugin command arrives on `ipcDispatchQueue` -> every UIKit /
//    WKWebView operation explicitly hops to `@MainActor` / `DispatchQueue.main`.
// 2. `load(webview:)` is strictly idempotent (`guard self.webview !== webview`).
// 3. Entrypoint uses `@_cdecl("init_plugin_lantern_ios") public func initPlugin()`
//    for Xcode 27 + `swift-rs` linking (`SWIFT_RS_RUNTIME_ARCHIVE = "Tauri"`).
// 4. N2–N9 extend `LanternIOSPlugin` via separate `NativeXxxModule.swift` files
//    without modifying this file.

import SwiftRs
import Tauri
import UIKit
import WebKit

private struct SetChromeModeArgs: Decodable {
  let mode: String
  let animated: Bool?
}

private struct SetThemeArgs: Decodable {
  let scheme: String
  let accentHex: String
  let surfaceHex: String
  let textPrimaryHex: String
}

private struct SetOverlaySuppressionArgs: Decodable {
  let suppressedTop: Bool
  let suppressedBottom: Bool
  let suppressedTabs: Bool
  let reason: String?
}

private struct SetPinchEnabledArgs: Decodable {
  let enabled: Bool
}

@objc public class LanternIOSPlugin: Plugin {
  public private(set) weak var webview: WKWebView?
  public let coordinator: NativeChromeCoordinator = {
    if Thread.isMainThread {
      return MainActor.assumeIsolated { NativeChromeCoordinator() }
    }
    return DispatchQueue.main.sync {
      MainActor.assumeIsolated { NativeChromeCoordinator() }
    }
  }()

  @objc public override func load(webview: WKWebView) {
    let attachBlock: @MainActor () -> Void = { [weak self, weak webview] in
      guard let self = self, let webview = webview else { return }
      // `Tauri.swift`'s `onWebviewCreated` does not set `handle.loaded`, so
      // `load(webview:)` may be called more than once for the same webview.
      guard self.webview !== webview else { return }
      self.webview = webview
      self.coordinator.attach(webview: webview, plugin: self)
    }

    if Thread.isMainThread {
      MainActor.assumeIsolated(attachBlock)
    } else {
      DispatchQueue.main.async {
        MainActor.assumeIsolated(attachBlock)
      }
    }
  }

  // MARK: - N1 Control-Channel Commands

  @objc public func setChromeMode(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SetChromeModeArgs.self)
    DispatchQueue.main.async { [weak self] in
      MainActor.assumeIsolated {
        self?.coordinator.setChromeMode(args.mode, animated: args.animated ?? false)
        invoke.resolve()
      }
    }
  }

  @objc public func setTheme(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SetThemeArgs.self)
    DispatchQueue.main.async { [weak self] in
      MainActor.assumeIsolated {
        self?.coordinator.setTheme(
          scheme: args.scheme,
          accentHex: args.accentHex,
          surfaceHex: args.surfaceHex,
          textPrimaryHex: args.textPrimaryHex
        )
        invoke.resolve()
      }
    }
  }

  @objc public func setOverlaySuppression(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SetOverlaySuppressionArgs.self)
    DispatchQueue.main.async { [weak self] in
      MainActor.assumeIsolated {
        self?.coordinator.setOverlaySuppression(
          top: args.suppressedTop,
          bottom: args.suppressedBottom,
          tabs: args.suppressedTabs,
          reason: args.reason
        )
        invoke.resolve()
      }
    }
  }

  @objc public func setPinchEnabled(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SetPinchEnabledArgs.self)
    DispatchQueue.main.async { [weak self] in
      MainActor.assumeIsolated {
        self?.coordinator.setPinchEnabled(args.enabled)
        invoke.resolve()
      }
    }
  }

  @objc public func getChromeMetrics(_ invoke: Invoke) {
    DispatchQueue.main.async { [weak self] in
      MainActor.assumeIsolated {
        guard let self = self else {
          invoke.reject("LanternIOSPlugin deallocated")
          return
        }
        invoke.resolve(self.coordinator.currentMetrics())
      }
    }
  }

  @objc public func inspectNativeChrome(_ invoke: Invoke) {
    DispatchQueue.main.async { [weak self] in
      MainActor.assumeIsolated {
        guard let self = self else {
          invoke.reject("LanternIOSPlugin deallocated")
          return
        }
        invoke.resolve(self.coordinator.inspectState())
      }
    }
  }
}

@_cdecl("init_plugin_lantern_ios")
public func initPlugin() -> Plugin {
  return LanternIOSPlugin()
}
