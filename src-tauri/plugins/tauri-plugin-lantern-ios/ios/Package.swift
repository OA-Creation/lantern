// swift-tools-version:5.9
// Lantern native iOS chrome plugin package (MIT License).

import PackageDescription

let package = Package(
  name: "tauri-plugin-lantern-ios",
  platforms: [
    .iOS(.v15),
    .macOS(.v13),
  ],
  products: [
    .library(
      name: "tauri-plugin-lantern-ios",
      type: .static,
      targets: ["tauri-plugin-lantern-ios"]
    )
  ],
  dependencies: [
    .package(name: "Tauri", path: "../.tauri/tauri-api")
  ],
  targets: [
    .target(
      name: "tauri-plugin-lantern-ios",
      dependencies: [
        .byName(name: "Tauri")
      ],
      path: "Sources"
    )
  ]
)
