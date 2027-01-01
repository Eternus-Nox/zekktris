import Foundation

/// A private call that rings on this device, or has just been answered here:
/// what AppStore has to remember so that it rings once, and not for a call
/// that somebody is in, or has done with, already.
struct CallRings {
    /// Being declined. Until the server has heard of it whoever calls is still
    /// there, and the next word about them would ring once more.
    var declining: Set<String> = []
    /// Answered, and not joined yet: its chat is being loaded (the call itself
    /// has started the app), or a stage is being left. Nil as soon as the call
    /// is over, or joining it would call them back.
    var answering: String?

    /// Whether somebody else being in the chat `channelId` is a new call.
    /// `here` is the call this device is in, `ringing` the one that rings.
    /// `mine` is where the server has the person, on any of their devices: if
    /// that is the same chat, they have answered over there, or it was they
    /// who called.
    func isNew(_ channelId: String, here: String?, ringing: String?, mine: String?) -> Bool {
        ![here, ringing, mine, answering].contains(channelId) && !declining.contains(channelId)
    }
}
