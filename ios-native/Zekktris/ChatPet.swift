import SwiftUI

/// The chat's Zekk Pet, over its messages: it hovers at one side, moves all
/// the time, hops when a message is added and shakes when somebody pokes. It
/// can be dragged anywhere over the messages and glides to the nearer side; a
/// tap opens the pet card. Only an overlay: nothing here changes the list
/// under it, and touches beside the pet go to the messages.
struct ChatPet: View {
    @EnvironmentObject private var store: AppStore
    @Environment(\.scenePhase) private var scenePhase
    let channelId: String
    let pet: PetDTO
    /// Something covers the chat: nobody can see the pet.
    let covered: Bool
    let openCard: () -> Void

    @MotionSetting(.pet) private var moves
    @State private var spot = PetSpot(from: .standard)
    /// The pet's middle while a finger drags it.
    @State private var held: CGPoint?
    @GestureState private var touched = false
    @State private var reaction: PetReaction?

    /// At most one hop in this many seconds, however fast they write.
    private static let hopEvery: TimeInterval = 2

    var body: some View {
        GeometryReader { geo in
            let area = geo.size
            if PetSpot.fits(area) {
                ZekkPetArt(stage: pet.status == .invited ? .egg : pet.stage,
                           mood: pet.mood,
                           progress: ZekkPet.levelProgress(pet).fraction,
                           palette: ZekkPetPalette.forTheme(store.themeId),
                           paused: covered || scenePhase == .background,
                           reaction: reaction)
                    .frame(width: 72, height: 72)
                    .frame(width: PetSpot.size, height: PetSpot.size)
                    .contentShape(Circle())
                    .scaleEffect(held == nil ? 1 : 1.1)
                    .animation(.easeOut(duration: 0.15), value: held == nil)
                    .gesture(drag(in: area))
                    .accessibilityElement()
                    .accessibilityAddTraits(.isButton)
                    .accessibilityLabel(ZekkPet.spokenName(
                        pet, maskProfane: store.family?.restrictions?.filterProfanity == true))
                    .accessibilityHint("Opens the pet card")
                    .accessibilityAction(.default, openCard)
                    .position(held.map { PetSpot.held(at: $0, in: area) } ?? spot.centre(in: area))
                    .animation(held == nil ? .spring(duration: 0.35, bounce: 0.25) : nil, value: held)
            }
        }
        .onChange(of: store.messages.last.map(name)) { old, new in
            // Added at the end, not another stretch of the history.
            guard let old, new != nil, store.messages.suffix(20).contains(where: { name($0) == old }) else { return }
            if let last = reaction, Date().timeIntervalSince(last.start) < Self.hopEvery { return }
            reaction = PetReaction(act: .hop, start: Date())
        }
        .onChange(of: store.petShakes[channelId]) { _, at in
            if let at { reaction = PetReaction(act: .shake, start: at) }
        }
        // A turn later: the swipe back asks about the same touch as it ends.
        .onChange(of: touched) { _, touched in
            DispatchQueue.main.async {
                store.fingerIsTaken = touched
                // The system took the touch away in the middle of a drag.
                if !touched { held = nil }
            }
        }
        .onDisappear { store.fingerIsTaken = false }
    }

    /// What a message is called from the moment it is sent: its id changes
    /// once the server has it.
    private func name(_ m: Message) -> String { m.nonce ?? m.id }

    private func drag(in area: CGSize) -> some Gesture {
        DragGesture(minimumDistance: 0, coordinateSpace: .global)
            .updating($touched) { _, touched, _ in touched = true }
            .onChanged { value in
                store.fingerIsTaken = true
                let by = value.translation
                guard held != nil || hypot(by.width, by.height) >= PetSpot.dragFrom else { return }
                let from = spot.centre(in: area)
                held = PetSpot.held(at: CGPoint(x: from.x + by.width, y: from.y + by.height), in: area)
            }
            .onEnded { _ in
                guard let at = held else { return tapped() }
                spot = PetSpot(letGoAt: at, in: area)
                spot.keep(in: .standard)
                held = nil
            }
    }

    private func tapped() {
        guard moves else { return openCard() }
        reaction = PetReaction(act: .hop, start: Date())
        // The card comes as it lands.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.4, execute: openCard)
    }
}

/// Whether a chat's pet waits in the header instead of hovering over the
/// messages: "Show in chat" on the pet card, per chat, on this device.
extension ChatPet {
    static func hiddenKey(_ channelId: String) -> String { "zk.pet.hidden.\(channelId)" }
}
