import SwiftUI

/// Something to choose for a row that is held.
struct HoldMenuItem {
    let title: String
    let symbol: String
    /// Whether it has a check, nil for one that never has.
    var isOn: Bool?
    var isDestructive = false
    let action: () -> Void
}

/// A menu of our own that looks like the system's. The system's takes the
/// finger that opened it away from the app, and in the channel list that
/// finger can still drag the row.
final class HoldMenu: UIControl {
    private let closed: () -> Void
    private var list = UIView()
    private var room = CGSize.zero

    /// Opens beside a finger, and calls `closed` once however it closes.
    init(_ groups: [[HoldMenuItem]], at finger: CGPoint, in window: UIWindow, closed: @escaping () -> Void) {
        self.closed = closed
        super.init(frame: window.bounds)
        autoresizingMask = [.flexibleWidth, .flexibleHeight]
        overrideUserInterfaceStyle = .dark
        accessibilityViewIsModal = true
        addAction(UIAction { [weak self] _ in self?.close() }, for: .touchDown)

        // On an iPad the keyboard can be open beside the list, and would cover it.
        window.endEditing(true)
        let free = window.bounds.inset(by: window.safeAreaInsets).insetBy(dx: 12, dy: 12)
        list = UIHostingConfiguration {
            HoldMenuList(groups: groups) { [weak self] item in
                self?.close()
                item.action()
            }
        }
        .margins(.all, 0)
        .makeContentView()
        addSubview(list)
        let size = list.systemLayoutSizeFitting(CGSize(width: 250, height: free.height), withHorizontalFittingPriority: .required,
                                                verticalFittingPriority: .fittingSizeLevel)
        let height = min(size.height, free.height)
        let isBelow = finger.y + 28 + height <= free.maxY
        let top = isBelow ? finger.y + 28 : finger.y - 28 - height
        list.frame = CGRect(x: min(max(finger.x - 125, free.minX), free.maxX - 250), y: min(max(top, free.minY), free.maxY - height),
                            width: 250, height: height)

        window.addSubview(self)
        room = bounds.size
        list.alpha = 0
        if !UIAccessibility.isReduceMotionEnabled {
            list.transform = CGAffineTransform(translationX: 0, y: isBelow ? -height / 10 : height / 10).scaledBy(x: 0.8, y: 0.8)
        }
        UIView.animate(withDuration: 0.25, delay: 0, usingSpringWithDamping: 0.8, initialSpringVelocity: 0, options: .allowUserInteraction) {
            self.list.alpha = 1
            self.list.transform = .identity
        }
        UIAccessibility.post(notification: .screenChanged, argument: list)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    func close() {
        guard isEnabled else { return }
        isEnabled = false
        isUserInteractionEnabled = false
        accessibilityViewIsModal = false
        closed()
        UIView.animate(withDuration: 0.15) { self.alpha = 0 } completion: { _ in self.removeFromSuperview() }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        // Turned, or made smaller: the rows are elsewhere now.
        if room != .zero, bounds.size != room { close() }
    }

    override func accessibilityPerformEscape() -> Bool {
        close()
        return true
    }
}

private struct HoldMenuList: View {
    let groups: [[HoldMenuItem]]
    let choose: (HoldMenuItem) -> Void
    @Environment(\.dynamicTypeSize) private var textSize

    var body: some View {
        // Very large text needs more than a phone has.
        ViewThatFits(in: .vertical) {
            items
            ScrollView { items }
        }
        .modifier(MenuLook())
    }

    private var items: some View {
        VStack(spacing: 0) {
            ForEach(groups.indices, id: \.self) { group in
                if group > 0 {
                    Rectangle().fill(Theme.ink3.opacity(0.35)).frame(height: 1)
                        .padding(.horizontal, 24)
                        .padding(.vertical, 8)
                }
                ForEach(groups[group].indices, id: \.self) { row(groups[group][$0]) }
            }
        }
        .padding(.vertical, 10)
    }

    private func row(_ item: HoldMenuItem) -> some View {
        Button { choose(item) } label: {
            HStack(spacing: 0) {
                if let isOn = item.isOn {
                    Image(systemName: "checkmark")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(Theme.ink1)
                        .opacity(isOn ? 1 : 0)
                        .frame(minWidth: 24, alignment: .leading)
                }
                // The words need all the room there is when they are very large.
                if !textSize.isAccessibilitySize {
                    Image(systemName: item.symbol)
                        .foregroundStyle(item.isDestructive ? Theme.danger : Theme.accent)
                        .frame(width: 26)
                }
                Text(item.title)
                    .foregroundStyle(item.isDestructive ? Theme.danger : Theme.ink1)
                    .padding(.leading, 12)
                Spacer(minLength: 0)
            }
            .font(.body)
            .padding(.horizontal, 20)
            .padding(.vertical, 6)
            .frame(minHeight: 42)
        }
        .buttonStyle(Pressed())
        .accessibilityAddTraits(item.isOn == true ? .isSelected : [])
    }

    private struct Pressed: ButtonStyle {
        func makeBody(configuration: Configuration) -> some View {
            configuration.label
                .background(Theme.ink1.opacity(configuration.isPressed ? 0.12 : 0))
                .contentShape(Rectangle())
        }
    }

    private struct MenuLook: ViewModifier {
        func body(content: Content) -> some View {
            if #available(iOS 26.0, *) {
                content.clipShape(.rect(cornerRadius: 26)).glassEffect(.regular, in: .rect(cornerRadius: 26))
            } else {
                content.background(.regularMaterial, in: .rect(cornerRadius: 14)).clipShape(.rect(cornerRadius: 14))
                    .shadow(color: .black.opacity(0.4), radius: 24, y: 8)
            }
        }
    }
}

extension [HoldMenuItem] {
    /// The same in a menu of the system.
    var menu: UIMenu {
        UIMenu(options: .displayInline, children: map { item in
            UIAction(title: item.title, image: UIImage(systemName: item.symbol), attributes: item.isDestructive ? .destructive : [],
                     state: item.isOn == true ? .on : .off) { _ in item.action() }
        })
    }
}
