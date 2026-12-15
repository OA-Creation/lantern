// Native iOS 26 `UISearchTab` 4-section search results module (M2 N7).
//
// Mounts `NativeSearchResultsViewController` (`UICollectionView` `.insetGrouped`
// + `UICollectionViewDiffableDataSource`) inside N2's `UISearchTab`
// `UINavigationController` + `UISearchController`. Renders all four
// `CommandPalette` groups (words / books / notes / commands) with UTF-16
// `NSRange` match highlighting, Dynamic Type serif/sans typography, iPad 680pt
// centered regular-width cards, hardware keyboard navigation (`↑/↓/↵/Esc/⌘K`)
// with CJK IME `markedTextRange` protection, and clean search dismissal before
// dispatching `searchRowSelect` to JS.
//
// Zero-file-conflict M2 N7 module:
// - Discovered dynamically by `NativeChromeCoordinator` via
//   `NSClassFromString("NativeSearchResultsModule")`.
// - Extends `LanternIOSPlugin` with `syncSearchResults` and `activateSearchTab`.
// - Enforces `/reader/*` zero-glass invariant: never activates in reader mode.

import Tauri
import UIKit

// MARK: - Wire Payloads (Frozen in N1 `models.rs`)

public struct SearchRowArgs: Decodable, Equatable {
  public let id: String
  public let group: String
  public let sfSymbol: String
  public let title: String
  public let matchStart: UInt32?
  public let matchLen: UInt32?
  public let subtitle: String?
  public let isSerif: Bool?
}

public struct SearchSectionArgs: Decodable, Equatable {
  public let id: String
  public let title: String
  public let rows: [SearchRowArgs]
}

public struct SyncSearchResultsArgs: Decodable, Equatable {
  public let query: String
  public let sections: [SearchSectionArgs]
  public let emptyText: String?
  public let footerText: String?
}

public struct ActivateSearchTabArgs: Decodable, Equatable {
  public let initialQuery: String?
}

private struct SearchRowSelectEvent: Encodable {
  let id: String
}

private struct SearchTabStateEvent: Encodable {
  let active: Bool
  let query: String
}

// MARK: - Custom `.insetGrouped` Result Cell

@MainActor
private final class NativeSearchResultCell: UICollectionViewListCell {
  private let iconBadge = UIView()
  private let iconView = UIImageView()
  private let textStack = UIStackView()
  private let titleLabel = UILabel()
  private let subtitleLabel = UILabel()
  private let returnHintLabel = UILabel()

  private var isKeyboardFocused: Bool = false
  private var currentAccentColor: UIColor = .systemIndigo
  private var currentSurfaceColor: UIColor = .secondarySystemGroupedBackground

  override init(frame: CGRect) {
    super.init(frame: frame)
    setupViews()
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  private func setupViews() {
    iconBadge.translatesAutoresizingMaskIntoConstraints = false
    iconBadge.layer.cornerRadius = 7
    iconBadge.layer.cornerCurve = .continuous
    iconBadge.clipsToBounds = true

    iconView.translatesAutoresizingMaskIntoConstraints = false
    iconView.contentMode = .scaleAspectFit
    iconView.preferredSymbolConfiguration = UIImage.SymbolConfiguration(pointSize: 15, weight: .medium)
    iconBadge.addSubview(iconView)

    titleLabel.numberOfLines = 1
    titleLabel.lineBreakMode = .byTruncatingTail
    titleLabel.adjustsFontForContentSizeCategory = true

    subtitleLabel.numberOfLines = 1
    subtitleLabel.lineBreakMode = .byTruncatingTail
    subtitleLabel.font = .preferredFont(forTextStyle: .footnote)
    subtitleLabel.textColor = .secondaryLabel
    subtitleLabel.adjustsFontForContentSizeCategory = true

    textStack.translatesAutoresizingMaskIntoConstraints = false
    textStack.axis = .vertical
    textStack.alignment = .fill
    textStack.spacing = 2
    textStack.addArrangedSubview(titleLabel)
    textStack.addArrangedSubview(subtitleLabel)

    returnHintLabel.translatesAutoresizingMaskIntoConstraints = false
    returnHintLabel.text = "↵"
    returnHintLabel.font = .preferredFont(forTextStyle: .footnote)
    returnHintLabel.textColor = .secondaryLabel
    returnHintLabel.adjustsFontForContentSizeCategory = true
    returnHintLabel.isHidden = true
    returnHintLabel.setContentHuggingPriority(.required, for: .horizontal)
    returnHintLabel.setContentCompressionResistancePriority(.required, for: .horizontal)

    contentView.addSubview(iconBadge)
    contentView.addSubview(textStack)
    contentView.addSubview(returnHintLabel)

    let minHeight = contentView.heightAnchor.constraint(greaterThanOrEqualToConstant: 48)
    minHeight.priority = .defaultHigh

    NSLayoutConstraint.activate([
      minHeight,
      iconBadge.leadingAnchor.constraint(equalTo: contentView.layoutMarginsGuide.leadingAnchor),
      iconBadge.centerYAnchor.constraint(equalTo: contentView.centerYAnchor),
      iconBadge.widthAnchor.constraint(equalToConstant: 28),
      iconBadge.heightAnchor.constraint(equalToConstant: 28),

      iconView.centerXAnchor.constraint(equalTo: iconBadge.centerXAnchor),
      iconView.centerYAnchor.constraint(equalTo: iconBadge.centerYAnchor),
      iconView.widthAnchor.constraint(lessThanOrEqualToConstant: 18),
      iconView.heightAnchor.constraint(lessThanOrEqualToConstant: 18),

      textStack.leadingAnchor.constraint(equalTo: iconBadge.trailingAnchor, constant: 12),
      textStack.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 9),
      textStack.bottomAnchor.constraint(equalTo: contentView.bottomAnchor, constant: -9),

      returnHintLabel.leadingAnchor.constraint(equalTo: textStack.trailingAnchor, constant: 8),
      returnHintLabel.trailingAnchor.constraint(equalTo: contentView.layoutMarginsGuide.trailingAnchor),
      returnHintLabel.centerYAnchor.constraint(equalTo: contentView.centerYAnchor),
    ])
  }

  func configure(
    row: SearchRowArgs,
    accentColor: UIColor,
    surfaceColor: UIColor,
    textPrimaryColor: UIColor,
    keyboardFocused: Bool
  ) {
    currentAccentColor = accentColor
    currentSurfaceColor = surfaceColor
    isKeyboardFocused = keyboardFocused

    iconView.image =
      UIImage(systemName: row.sfSymbol) ?? UIImage(systemName: "magnifyingglass")
    iconView.tintColor = keyboardFocused ? accentColor : .secondaryLabel
    iconBadge.backgroundColor = keyboardFocused ? surfaceColor : .secondarySystemFill

    let baseFont = Self.titleFont(for: row)
    let attributed = NSMutableAttributedString(
      string: row.title,
      attributes: [
        .font: baseFont,
        .foregroundColor: textPrimaryColor,
      ]
    )

    if let start = row.matchStart, let len = row.matchLen, len > 0 {
      let nsTitle = row.title as NSString
      let loc = Int(start)
      let length = Int(len)
      if loc >= 0 && loc + length <= nsTitle.length {
        attributed.addAttributes(
          [
            .foregroundColor: accentColor,
            .font: Self.highlightFont(from: baseFont),
          ],
          range: NSRange(location: loc, length: length)
        )
      }
    }
    titleLabel.attributedText = attributed

    if let subtitle = row.subtitle, !subtitle.isEmpty {
      subtitleLabel.text = subtitle
      subtitleLabel.isHidden = false
      accessibilityLabel = "\(row.title), \(subtitle)"
    } else {
      subtitleLabel.text = nil
      subtitleLabel.isHidden = true
      accessibilityLabel = row.title
    }

    returnHintLabel.isHidden = !keyboardFocused
    accessibilityIdentifier = "lantern.search.row.\(row.id)"
    accessibilityTraits = .button

    setNeedsUpdateConfiguration()
  }

  override func updateConfiguration(using state: UICellConfigurationState) {
    super.updateConfiguration(using: state)
    var background = UIBackgroundConfiguration.listGroupedCell()
    if state.isHighlighted {
      background.backgroundColor = currentAccentColor.withAlphaComponent(0.18)
    } else if isKeyboardFocused {
      background.backgroundColor = currentAccentColor.withAlphaComponent(0.12)
    } else if GlassSurface.currentTier() == .tierC {
      background.backgroundColor = currentSurfaceColor
    }
    backgroundConfiguration = background
  }

  private static func titleFont(for row: SearchRowArgs) -> UIFont {
    let textStyle: UIFont.TextStyle = (row.group == "words") ? .callout : .body
    let baseDescriptor = UIFontDescriptor.preferredFontDescriptor(withTextStyle: textStyle)
    if row.isSerif == true {
      let serifDescriptor = baseDescriptor.withDesign(.serif) ?? baseDescriptor
      let weighted = serifDescriptor.withSymbolicTraits(.traitBold) ?? serifDescriptor
      return UIFont(descriptor: weighted, size: 0)
    }
    return UIFont.preferredFont(forTextStyle: textStyle)
  }

  private static func highlightFont(from baseFont: UIFont) -> UIFont {
    if baseFont.fontDescriptor.symbolicTraits.contains(.traitBold) {
      return baseFont
    }
    if let boldDescriptor = baseFont.fontDescriptor.withSymbolicTraits(.traitBold) {
      return UIFont(descriptor: boldDescriptor, size: baseFont.pointSize)
    }
    return baseFont
  }
}

// MARK: - 4-Section Native Search Results View Controller

@MainActor
private final class NativeSearchResultsViewController: UIViewController, UICollectionViewDelegate {
  var onSelectRow: ((String) -> Void)?
  var onRequestDismiss: (() -> Void)?
  var onToggleCommandK: (() -> Void)?
  weak var searchTextField: UITextField?

  private var collectionView: UICollectionView!
  private var dataSource: UICollectionViewDiffableDataSource<String, String>!

  private let emptyContainer = UIStackView()
  private let emptyIconView = UIImageView()
  private let emptyTitleLabel = UILabel()
  private let emptyFooterLabel = UILabel()

  private var sections: [SearchSectionArgs] = []
  private var sectionsById: [String: SearchSectionArgs] = [:]
  private var rowsById: [String: SearchRowArgs] = [:]
  private var flatRowIds: [String] = []
  private var keyboardSelectedIndex: Int?
  private var lastQuery: String = ""
  private var emptyText: String?
  private var footerText: String?
  private var hasReceivedResults: Bool = false

  private var accentColor: UIColor = .systemIndigo
  private var surfaceColor: UIColor = .secondarySystemGroupedBackground
  private var textPrimaryColor: UIColor = .label

  override var canBecomeFirstResponder: Bool { true }

  override var keyCommands: [UIKeyCommand]? {
    let down = UIKeyCommand(
      input: UIKeyCommand.inputDownArrow,
      modifierFlags: [],
      action: #selector(handleArrowDown)
    )
    let up = UIKeyCommand(
      input: UIKeyCommand.inputUpArrow,
      modifierFlags: [],
      action: #selector(handleArrowUp)
    )
    let enter = UIKeyCommand(
      input: "\r",
      modifierFlags: [],
      action: #selector(handleReturnKey)
    )
    let escape = UIKeyCommand(
      input: UIKeyCommand.inputEscape,
      modifierFlags: [],
      action: #selector(handleEscapeKey)
    )
    let cmdK = UIKeyCommand(
      input: "k",
      modifierFlags: .command,
      action: #selector(handleCommandK)
    )
    for command in [down, up, enter, escape, cmdK] {
      command.wantsPriorityOverSystemBehavior = true
    }
    return [down, up, enter, escape, cmdK]
  }

  override func viewDidLoad() {
    super.viewDidLoad()
    applyBackgroundAppearance()
    setupCollectionView()
    setupDataSource()
    setupEmptyState()
    updateEmptyStateVisibility()
  }

  override func traitCollectionDidChange(_ previousTraitCollection: UITraitCollection?) {
    super.traitCollectionDidChange(previousTraitCollection)
    if previousTraitCollection?.horizontalSizeClass != traitCollection.horizontalSizeClass {
      collectionView?.collectionViewLayout.invalidateLayout()
    }
  }

  // MARK: - Setup

  private func setupCollectionView() {
    let layout = UICollectionViewCompositionalLayout { [weak self] sectionIndex, layoutEnvironment in
      var config = UICollectionLayoutListConfiguration(appearance: .insetGrouped)
      config.headerMode = .supplementary
      let isLastSection =
        self.map { sectionIndex == $0.sections.count - 1 && !($0.footerText ?? "").isEmpty } ?? false
      config.footerMode = isLastSection ? .supplementary : .none
      config.showsSeparators = true
      config.backgroundColor = .clear

      let section = NSCollectionLayoutSection.list(using: config, layoutEnvironment: layoutEnvironment)

      // iPad Regular width: center grouped cards at 680pt max width while
      // keeping full-width scroll interaction and edge scroll indicator.
      let containerWidth = layoutEnvironment.container.effectiveContentSize.width
      let maxCardWidth: CGFloat = 680
      if layoutEnvironment.traitCollection.horizontalSizeClass == .regular,
        containerWidth > maxCardWidth + 32
      {
        let sideInset = floor((containerWidth - maxCardWidth) * 0.5)
        section.contentInsets = NSDirectionalEdgeInsets(
          top: section.contentInsets.top,
          leading: sideInset,
          bottom: section.contentInsets.bottom,
          trailing: sideInset
        )
      }
      return section
    }

    collectionView = UICollectionView(frame: .zero, collectionViewLayout: layout)
    collectionView.translatesAutoresizingMaskIntoConstraints = false
    collectionView.backgroundColor = .clear
    collectionView.delegate = self
    collectionView.keyboardDismissMode = .onDrag
    collectionView.alwaysBounceVertical = true
    collectionView.accessibilityIdentifier = "lantern.search.collection"
    view.addSubview(collectionView)

    NSLayoutConstraint.activate([
      collectionView.topAnchor.constraint(equalTo: view.topAnchor),
      collectionView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      collectionView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      collectionView.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor),
    ])
  }

  private func setupDataSource() {
    let cellRegistration = UICollectionView.CellRegistration<NativeSearchResultCell, String> {
      [weak self] cell, _, rowId in
      guard let self = self, let row = self.rowsById[rowId] else { return }
      let focused = self.isRowKeyboardFocused(rowId)
      cell.configure(
        row: row,
        accentColor: self.accentColor,
        surfaceColor: self.surfaceColor,
        textPrimaryColor: self.textPrimaryColor,
        keyboardFocused: focused
      )
    }

    let headerRegistration = UICollectionView.SupplementaryRegistration<UICollectionViewListCell>(
      elementKind: UICollectionView.elementKindSectionHeader
    ) { [weak self] headerView, _, indexPath in
      guard let self = self, indexPath.section < self.sections.count else { return }
      let section = self.sections[indexPath.section]
      var content = UIListContentConfiguration.groupedHeader()
      content.text = section.title
      content.textProperties.font = .preferredFont(forTextStyle: .footnote)
      content.textProperties.color = .secondaryLabel
      headerView.contentConfiguration = content
      headerView.accessibilityIdentifier = "lantern.search.section.\(section.id)"
    }

    let footerRegistration = UICollectionView.SupplementaryRegistration<UICollectionViewListCell>(
      elementKind: UICollectionView.elementKindSectionFooter
    ) { [weak self] footerView, _, _ in
      var content = UIListContentConfiguration.groupedFooter()
      content.text = self?.footerText
      content.textProperties.font = .preferredFont(forTextStyle: .footnote)
      content.textProperties.color = .secondaryLabel
      content.textProperties.alignment = .center
      footerView.contentConfiguration = content
      footerView.accessibilityIdentifier = "lantern.search.footer"
    }

    dataSource = UICollectionViewDiffableDataSource<String, String>(
      collectionView: collectionView
    ) { collectionView, indexPath, rowId in
      collectionView.dequeueConfiguredReusableCell(
        using: cellRegistration,
        for: indexPath,
        item: rowId
      )
    }

    dataSource.supplementaryViewProvider = { collectionView, kind, indexPath in
      if kind == UICollectionView.elementKindSectionHeader {
        return collectionView.dequeueConfiguredReusableSupplementary(
          using: headerRegistration,
          for: indexPath
        )
      }
      if kind == UICollectionView.elementKindSectionFooter {
        return collectionView.dequeueConfiguredReusableSupplementary(
          using: footerRegistration,
          for: indexPath
        )
      }
      return nil
    }
  }

  private func setupEmptyState() {
    emptyContainer.translatesAutoresizingMaskIntoConstraints = false
    emptyContainer.axis = .vertical
    emptyContainer.alignment = .center
    emptyContainer.spacing = 8
    emptyContainer.isHidden = true
    emptyContainer.accessibilityIdentifier = "lantern.search.empty"

    emptyIconView.image = UIImage(
      systemName: "magnifyingglass",
      withConfiguration: UIImage.SymbolConfiguration(pointSize: 28, weight: .regular)
    )
    emptyIconView.tintColor = .tertiaryLabel

    emptyTitleLabel.font = .preferredFont(forTextStyle: .headline)
    emptyTitleLabel.textColor = .secondaryLabel
    emptyTitleLabel.textAlignment = .center
    emptyTitleLabel.numberOfLines = 0
    emptyTitleLabel.adjustsFontForContentSizeCategory = true

    emptyFooterLabel.font = .preferredFont(forTextStyle: .footnote)
    emptyFooterLabel.textColor = .tertiaryLabel
    emptyFooterLabel.textAlignment = .center
    emptyFooterLabel.numberOfLines = 0
    emptyFooterLabel.adjustsFontForContentSizeCategory = true

    emptyContainer.addArrangedSubview(emptyIconView)
    emptyContainer.addArrangedSubview(emptyTitleLabel)
    emptyContainer.addArrangedSubview(emptyFooterLabel)
    view.addSubview(emptyContainer)

    NSLayoutConstraint.activate([
      emptyContainer.centerXAnchor.constraint(equalTo: view.safeAreaLayoutGuide.centerXAnchor),
      emptyContainer.centerYAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor, constant: -140),
      emptyContainer.leadingAnchor.constraint(
        greaterThanOrEqualTo: view.safeAreaLayoutGuide.leadingAnchor,
        constant: 32
      ),
      emptyContainer.trailingAnchor.constraint(
        lessThanOrEqualTo: view.safeAreaLayoutGuide.trailingAnchor,
        constant: -32
      ),
    ])
  }

  // MARK: - Public Updates

  func applyTheme(
    scheme: String,
    accentColor: UIColor,
    surfaceColor: UIColor,
    textPrimaryColor: UIColor
  ) {
    self.accentColor = accentColor
    self.surfaceColor = surfaceColor
    self.textPrimaryColor = textPrimaryColor
    overrideUserInterfaceStyle = (scheme == "dark") ? .dark : .light
    applyBackgroundAppearance()
    reconfigureAllVisibleItems()
  }

  func applyBackgroundAppearance() {
    guard isViewLoaded else { return }
    switch GlassSurface.currentTier() {
    case .tierA, .tierB:
      view.backgroundColor = .systemGroupedBackground
    case .tierC:
      view.backgroundColor = surfaceColor
    }
  }

  func resetKeyboardSelection() {
    let previousId = currentKeyboardFocusedRowId()
    keyboardSelectedIndex = nil
    if let previousId = previousId {
      reconfigureItems([previousId])
    }
  }

  func applyResults(_ args: SyncSearchResultsArgs) {
    loadViewIfNeeded()
    let previousRows = rowsById
    let previousQuery = lastQuery
    let previousSectionCount = sections.count
    let previousFooter = footerText

    // Deduplicate sections & row IDs defensively so DiffableDataSource never traps.
    var seenSections = Set<String>()
    var seenRows = Set<String>()
    var sanitizedSections: [SearchSectionArgs] = []
    var nextSectionsById: [String: SearchSectionArgs] = [:]
    var nextRowsById: [String: SearchRowArgs] = [:]
    var nextFlatIds: [String] = []

    for section in args.sections where !section.rows.isEmpty {
      guard !seenSections.contains(section.id) else { continue }
      var uniqueRows: [SearchRowArgs] = []
      for row in section.rows {
        guard !seenRows.contains(row.id) else { continue }
        seenRows.insert(row.id)
        uniqueRows.append(row)
        nextRowsById[row.id] = row
        nextFlatIds.append(row.id)
      }
      if !uniqueRows.isEmpty {
        seenSections.insert(section.id)
        let cleanSection = SearchSectionArgs(id: section.id, title: section.title, rows: uniqueRows)
        sanitizedSections.append(cleanSection)
        nextSectionsById[cleanSection.id] = cleanSection
      }
    }

    sections = sanitizedSections
    sectionsById = nextSectionsById
    rowsById = nextRowsById
    flatRowIds = nextFlatIds
    lastQuery = args.query
    emptyText = args.emptyText
    footerText = args.footerText
    hasReceivedResults = true

    if args.query != previousQuery {
      keyboardSelectedIndex = nil
    } else if let idx = keyboardSelectedIndex {
      if flatRowIds.isEmpty {
        keyboardSelectedIndex = nil
      } else {
        keyboardSelectedIndex = min(idx, flatRowIds.count - 1)
      }
    }

    var snapshot = NSDiffableDataSourceSnapshot<String, String>()
    var itemsToReconfigure: [String] = []
    for section in sanitizedSections {
      snapshot.appendSections([section.id])
      let ids = section.rows.map(\.id)
      snapshot.appendItems(ids, toSection: section.id)
      for row in section.rows {
        if let prev = previousRows[row.id], prev != row {
          itemsToReconfigure.append(row.id)
        }
      }
    }
    if !itemsToReconfigure.isEmpty {
      snapshot.reconfigureItems(itemsToReconfigure)
    }

    dataSource.apply(snapshot, animatingDifferences: false)

    // Invalidate layout when section count or footer text changes so the last
    // section's grouped footer supplementary view updates cleanly.
    if previousSectionCount != sanitizedSections.count || previousFooter != footerText {
      collectionView.collectionViewLayout.invalidateLayout()
    }

    updateEmptyStateVisibility()
  }

  func activateSelectedOrFirstRow() {
    guard !hasMarkedText else { return }
    guard !flatRowIds.isEmpty else { return }
    let index = keyboardSelectedIndex ?? 0
    guard index >= 0 && index < flatRowIds.count else { return }
    onSelectRow?(flatRowIds[index])
  }

  // MARK: - Helpers

  private var hasMarkedText: Bool {
    searchTextField?.markedTextRange != nil
  }

  private func currentKeyboardFocusedRowId() -> String? {
    guard let idx = keyboardSelectedIndex, idx >= 0, idx < flatRowIds.count else { return nil }
    return flatRowIds[idx]
  }

  private func isRowKeyboardFocused(_ rowId: String) -> Bool {
    currentKeyboardFocusedRowId() == rowId
  }

  private func updateEmptyStateVisibility() {
    let showEmpty = hasReceivedResults && flatRowIds.isEmpty
    emptyTitleLabel.text = emptyText
    emptyFooterLabel.text = footerText
    emptyFooterLabel.isHidden = (footerText ?? "").isEmpty
    emptyContainer.isHidden = !showEmpty
  }

  private func reconfigureItems(_ ids: [String]) {
    guard let dataSource = dataSource else { return }
    var snapshot = dataSource.snapshot()
    let valid = ids.filter { snapshot.indexOfItem($0) != nil }
    guard !valid.isEmpty else { return }
    snapshot.reconfigureItems(valid)
    dataSource.apply(snapshot, animatingDifferences: false)
  }

  private func reconfigureAllVisibleItems() {
    guard isViewLoaded, let dataSource = dataSource else { return }
    var snapshot = dataSource.snapshot()
    let all = snapshot.itemIdentifiers
    guard !all.isEmpty else { return }
    snapshot.reconfigureItems(all)
    dataSource.apply(snapshot, animatingDifferences: false)
  }

  private func moveKeyboardSelection(delta: Int) {
    guard !hasMarkedText else { return }
    let count = flatRowIds.count
    guard count > 0 else { return }

    let previousId = currentKeyboardFocusedRowId()
    let nextIndex: Int
    if let current = keyboardSelectedIndex {
      nextIndex = (((current + delta) % count) + count) % count
    } else {
      nextIndex = delta >= 0 ? 0 : (count - 1)
    }
    keyboardSelectedIndex = nextIndex

    let nextId = flatRowIds[nextIndex]
    var changed = [nextId]
    if let prev = previousId, prev != nextId {
      changed.append(prev)
    }
    reconfigureItems(changed)

    if let indexPath = dataSource.indexPath(for: nextId) {
      collectionView.scrollToItem(at: indexPath, at: .centeredVertically, animated: true)
    }
  }

  // MARK: - Key Command Handlers

  @objc private func handleArrowDown() {
    moveKeyboardSelection(delta: 1)
  }

  @objc private func handleArrowUp() {
    moveKeyboardSelection(delta: -1)
  }

  @objc private func handleReturnKey() {
    activateSelectedOrFirstRow()
  }

  @objc private func handleEscapeKey() {
    onRequestDismiss?()
  }

  @objc private func handleCommandK() {
    onToggleCommandK?()
  }

  // MARK: - UICollectionViewDelegate

  func collectionView(_ collectionView: UICollectionView, didSelectItemAt indexPath: IndexPath) {
    collectionView.deselectItem(at: indexPath, animated: true)
    guard let rowId = dataSource.itemIdentifier(for: indexPath) else { return }
    onSelectRow?(rowId)
  }
}

// MARK: - ChromeOverlayModule

@MainActor
@objc(NativeSearchResultsModule)
public final class NativeSearchResultsModule: NSObject, ChromeOverlayModule,
  UISearchResultsUpdating, UISearchControllerDelegate, UISearchBarDelegate
{
  public nonisolated var moduleName: String { "NativeSearchResultsModule" }

  private weak var coordinator: NativeChromeCoordinator?
  private weak var tabBarModule: NativeTabBarModule?

  private let primaryResultsVC = NativeSearchResultsViewController()
  private var attachedTextFieldReturnTarget: Bool = false
  private var isDispatchingSelection: Bool = false
  private var latestResults: SyncSearchResultsArgs?

  // Modal fallback (used on iOS 15–17 or when ⌘K is pressed on `/book/:id` or `/flashcards`).
  private var modalNavController: UINavigationController?
  private var modalResultsVC: NativeSearchResultsViewController?
  private var modalSearchController: UISearchController?
  private var lastModalEmittedQuery: String?

  public required override init() {
    super.init()
  }

  // MARK: - ChromeOverlayModule

  public nonisolated func attach(to coordinator: NativeChromeCoordinator) {
    MainActor.assumeIsolated {
      self.coordinator = coordinator
      configure(resultsVC: primaryResultsVC)
      applyCurrentTheme(to: primaryResultsVC)

      if let tabBar = coordinator.module(named: "NativeTabBarModule") as? NativeTabBarModule {
        self.tabBarModule = tabBar
        tabBar.installSearchResultsViewController(primaryResultsVC)
        bindSearchTextFieldIfNeeded(for: tabBar)

        let existingActiveChanged = tabBar.onSearchActiveChanged
        tabBar.onSearchActiveChanged = { [weak self, weak tabBar] active in
          existingActiveChanged?(active)
          guard let self = self else { return }
          if active {
            if let tabBar = tabBar {
              self.bindSearchTextFieldIfNeeded(for: tabBar)
            }
            self.primaryResultsVC.resetKeyboardSelection()
          } else {
            self.primaryResultsVC.resetKeyboardSelection()
            // Clear text on dismiss so reopening UISearchTab starts clean.
            if tabBar?.searchController?.searchBar.text?.isEmpty == false {
              tabBar?.searchController?.searchBar.text = nil
            }
          }
        }

        let existingQueryChanged = tabBar.onSearchQueryChanged
        tabBar.onSearchQueryChanged = { [weak self] query in
          existingQueryChanged?(query)
          self?.primaryResultsVC.resetKeyboardSelection()
        }
      }
    }
  }

  public nonisolated func chromeModeDidChange(_ mode: String, animated: Bool) {
    MainActor.assumeIsolated {
      if mode == "reader" {
        dismissModalSearchIfActive(animated: false, emitEvent: true)
      }
    }
  }

  public nonisolated func themeDidChange(
    scheme: String,
    accentHex: String,
    surfaceHex: String,
    textPrimaryHex: String
  ) {
    MainActor.assumeIsolated {
      applyCurrentTheme(to: primaryResultsVC)
      if let modalVC = modalResultsVC {
        applyCurrentTheme(to: modalVC)
      }
    }
  }

  public nonisolated func reduceTransparencyDidChange(_ reduced: Bool) {
    MainActor.assumeIsolated {
      primaryResultsVC.applyBackgroundAppearance()
      modalResultsVC?.applyBackgroundAppearance()
    }
  }

  // MARK: - N7 Command Handlers

  public func syncResults(_ args: SyncSearchResultsArgs) {
    latestResults = args
    primaryResultsVC.applyResults(args)
    modalResultsVC?.applyResults(args)
  }

  public func activateSearch(initialQuery: String? = nil) {
    guard let coordinator = coordinator else { return }
    // Hard zero-glass redline: never open native search on `/reader/*`.
    guard !coordinator.isReaderMode else { return }

    if #available(iOS 18.0, *),
      coordinator.chromeMode == "home",
      coordinator.tabBarController.tabs.contains(where: { $0 is UISearchTab }),
      let tabBar = tabBarModule ?? (coordinator.module(named: "NativeTabBarModule") as? NativeTabBarModule)
    {
      self.tabBarModule = tabBar
      bindSearchTextFieldIfNeeded(for: tabBar)
      tabBar.activateSearch(initialQuery: initialQuery)
      return
    }

    presentModalSearchFallback(initialQuery: initialQuery)
  }

  // MARK: - Private Wiring

  private func configure(resultsVC: NativeSearchResultsViewController) {
    resultsVC.onSelectRow = { [weak self] rowId in
      self?.handleRowSelection(rowId)
    }
    resultsVC.onRequestDismiss = { [weak self] in
      self?.dismissActiveSearch(animated: true)
    }
    resultsVC.onToggleCommandK = { [weak self] in
      self?.dismissActiveSearch(animated: true)
    }
  }

  private func applyCurrentTheme(to vc: NativeSearchResultsViewController) {
    guard let coordinator = coordinator else { return }
    vc.applyTheme(
      scheme: coordinator.themeScheme,
      accentColor: coordinator.accentColor,
      surfaceColor: coordinator.surfaceColor,
      textPrimaryColor: coordinator.textPrimaryColor
    )
  }

  private func bindSearchTextFieldIfNeeded(for tabBar: NativeTabBarModule) {
    guard let textField = tabBar.searchController?.searchBar.searchTextField else { return }
    primaryResultsVC.searchTextField = textField
    guard !attachedTextFieldReturnTarget else { return }
    attachedTextFieldReturnTarget = true
    textField.addTarget(
      self,
      action: #selector(handlePrimarySearchFieldReturn),
      for: .editingDidEndOnExit
    )
  }

  @objc private func handlePrimarySearchFieldReturn() {
    guard coordinator?.tabBarController.isSearchActive == true else { return }
    primaryResultsVC.activateSelectedOrFirstRow()
  }

  @objc private func handleModalSearchFieldReturn() {
    guard modalNavController != nil else { return }
    modalResultsVC?.activateSelectedOrFirstRow()
  }

  private func handleRowSelection(_ rowId: String) {
    guard !isDispatchingSelection else { return }
    isDispatchingSelection = true
    defer { isDispatchingSelection = false }

    // Always exit search state BEFORE dispatching the row action to JS so
    // opening a book into `/reader/*` never leaves UISearchController on screen.
    if modalNavController != nil {
      dismissModalSearchIfActive(animated: false, emitEvent: true)
    } else {
      tabBarModule?.searchController?.searchBar.text = nil
      tabBarModule?.dismissSearchAndRestoreWorkspace(animated: false)
    }

    emitRowSelect(id: rowId)
  }

  private func dismissActiveSearch(animated: Bool) {
    if modalNavController != nil {
      dismissModalSearchIfActive(animated: animated, emitEvent: true)
    } else {
      tabBarModule?.searchController?.searchBar.text = nil
      tabBarModule?.dismissSearchAndRestoreWorkspace(animated: animated)
    }
  }

  private func emitRowSelect(id: String) {
    guard let plugin = coordinator?.plugin else { return }
    do {
      try plugin.trigger("searchRowSelect", data: SearchRowSelectEvent(id: id))
    } catch {
      // Non-fatal.
    }
  }

  private func emitModalSearchState(active: Bool, query: String) {
    guard let plugin = coordinator?.plugin else { return }
    do {
      try plugin.trigger("searchStateChange", data: SearchTabStateEvent(active: active, query: query))
    } catch {
      // Non-fatal.
    }
  }

  // MARK: - Modal Fallback (iOS 15–17 or Non-Home Routes)

  private func presentModalSearchFallback(initialQuery: String?) {
    guard let rootVC = coordinator?.rootViewController else { return }
    if let existingNav = modalNavController, existingNav.presentingViewController != nil {
      if let q = initialQuery {
        modalSearchController?.searchBar.text = q
        if q != lastModalEmittedQuery {
          lastModalEmittedQuery = q
          modalResultsVC?.resetKeyboardSelection()
          emitModalSearchState(active: true, query: q)
        }
      }
      modalSearchController?.isActive = true
      modalSearchController?.searchBar.becomeFirstResponder()
      return
    }

    let resultsVC = NativeSearchResultsViewController()
    configure(resultsVC: resultsVC)
    applyCurrentTheme(to: resultsVC)
    if let cached = latestResults {
      resultsVC.applyResults(cached)
    }

    let controller = UISearchController(searchResultsController: nil)
    controller.obscuresBackgroundDuringPresentation = false
    controller.hidesNavigationBarDuringPresentation = false
    controller.automaticallyShowsCancelButton = true
    controller.searchResultsUpdater = self
    controller.delegate = self
    controller.searchBar.delegate = self
    controller.searchBar.placeholder = tabBarModule?.searchController?.searchBar.placeholder
    controller.searchBar.accessibilityIdentifier = "lantern.search.bar"
    controller.searchBar.searchTextField.accessibilityIdentifier = "lantern.search.field"
    controller.searchBar.searchTextField.addTarget(
      self,
      action: #selector(handleModalSearchFieldReturn),
      for: .editingDidEndOnExit
    )

    resultsVC.searchTextField = controller.searchBar.searchTextField
    resultsVC.definesPresentationContext = true
    resultsVC.navigationItem.title = tabBarModule?.searchNavigationController?.topViewController?.navigationItem.title
    resultsVC.navigationItem.searchController = controller
    resultsVC.navigationItem.hidesSearchBarWhenScrolling = false
    resultsVC.navigationItem.rightBarButtonItem = UIBarButtonItem(
      barButtonSystemItem: .cancel,
      target: self,
      action: #selector(handleModalCancelTapped)
    )

    let nav = UINavigationController(rootViewController: resultsVC)
    nav.modalPresentationStyle = .pageSheet
    if let coordinator = coordinator {
      nav.overrideUserInterfaceStyle = (coordinator.themeScheme == "dark") ? .dark : .light
    }

    modalResultsVC = resultsVC
    modalSearchController = controller
    modalNavController = nav

    let query = initialQuery ?? ""
    controller.searchBar.text = query
    lastModalEmittedQuery = query

    rootVC.present(nav, animated: true) { [weak self] in
      self?.modalSearchController?.isActive = true
      self?.modalSearchController?.searchBar.becomeFirstResponder()
    }
    emitModalSearchState(active: true, query: query)
  }

  @objc private func handleModalCancelTapped() {
    dismissModalSearchIfActive(animated: true, emitEvent: true)
  }

  private func dismissModalSearchIfActive(animated: Bool, emitEvent: Bool) {
    guard let nav = modalNavController else { return }
    modalNavController = nil
    modalResultsVC = nil
    let search = modalSearchController
    modalSearchController = nil
    lastModalEmittedQuery = nil

    search?.searchBar.resignFirstResponder()
    if search?.isActive == true {
      search?.isActive = false
    }
    if nav.presentingViewController != nil {
      nav.dismiss(animated: animated)
    }
    if emitEvent {
      emitModalSearchState(active: false, query: "")
    }
  }

  // MARK: - Modal UISearchController Delegates

  public func updateSearchResults(for searchController: UISearchController) {
    guard searchController === modalSearchController else { return }
    if searchController.searchBar.searchTextField.markedTextRange != nil {
      return
    }
    let query = searchController.searchBar.text ?? ""
    if query == lastModalEmittedQuery {
      return
    }
    lastModalEmittedQuery = query
    modalResultsVC?.resetKeyboardSelection()
    emitModalSearchState(active: true, query: query)
  }

  public func searchBarCancelButtonClicked(_ searchBar: UISearchBar) {
    guard searchBar === modalSearchController?.searchBar else { return }
    dismissModalSearchIfActive(animated: true, emitEvent: true)
  }

  public func didDismissSearchController(_ searchController: UISearchController) {
    guard searchController === modalSearchController else { return }
    dismissModalSearchIfActive(animated: true, emitEvent: true)
  }
}

// MARK: - LanternIOSPlugin N7 Command Extensions

extension LanternIOSPlugin {
  @objc public func syncSearchResults(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SyncSearchResultsArgs.self)
    DispatchQueue.main.async { [weak self] in
      MainActor.assumeIsolated {
        guard let self = self else {
          invoke.reject("LanternIOSPlugin deallocated")
          return
        }
        if let module = self.coordinator.module(named: "NativeSearchResultsModule")
          as? NativeSearchResultsModule
        {
          module.syncResults(args)
        }
        invoke.resolve()
      }
    }
  }

  @objc public func activateSearchTab(_ invoke: Invoke) throws {
    let args = try? invoke.parseArgs(ActivateSearchTabArgs.self)
    DispatchQueue.main.async { [weak self] in
      MainActor.assumeIsolated {
        guard let self = self else {
          invoke.reject("LanternIOSPlugin deallocated")
          return
        }
        if let module = self.coordinator.module(named: "NativeSearchResultsModule")
          as? NativeSearchResultsModule
        {
          module.activateSearch(initialQuery: args?.initialQuery)
        }
        invoke.resolve()
      }
    }
  }
}
