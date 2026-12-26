import Foundation

/// A send the composer repeats with the SAME nonce, so that if an earlier
/// attempt reached the server after all, the server answers with the message
/// it stored (migration 0139) instead of posting it a second time.
///
/// Two ways one comes about:
///  • a share the share sheet couldn't finish — its background upload
///    failed, or "Save for Zekktris" after a send that may have arrived. It
///    reaches the composer with the nonce that send used
///    (ShareHandoff.stagedPayload → AppStore.StagedShare), when it lands in
///    an empty composer in the conversation it was sent to;
///  • an attachment send from the composer that failed: its picks and
///    caption are put back, and Send again is a retry of it — like Retry on
///    a failed text bubble, which reuses its nonce too. Not after a cancel
///    (AppStore.mayResend).
///
/// Only while the composer holds exactly what was sent: the same
/// conversation, text, attachments (by their chips' ids) and reply. Anything
/// changed makes it a different message, which gets a new nonce — the old
/// one would be answered with the first message, not this one.
struct ComposerResend: Equatable, Codable {
    let nonce: String
    let channelId: String
    /// The composer's draft as it was sent (before trimming).
    let text: String
    let attachmentIds: [UUID]
    let replyToId: String?

    /// The nonce to send with, if the composer still holds this send.
    func nonce(channelId: String, text: String, attachmentIds: [UUID], replyToId: String?) -> String? {
        guard channelId == self.channelId, text == self.text,
              attachmentIds == self.attachmentIds, replyToId == self.replyToId else { return nil }
        return nonce
    }
}

/// Where a send's confirmed message goes when it replaces the send's
/// optimistic placeholder (AppStore.upsert). Usually the placeholder's slot,
/// at the bottom. But a repeated nonce (a resend, above) can be answered with
/// a message stored long before, older than messages loaded below it.
///
/// Placed among the CONFIRMED messages only. Other placeholders (sends still
/// on their way) carry the device's clock, not the server's, so they don't
/// say where a message belongs; they keep their slots, in the order they
/// were sent.
enum ConfirmedLanding: Equatable {
    /// Into the slot of the same message, already loaded (a refetch got there
    /// first), when a confirmed message lies between the two: the twin sits
    /// where the server's order put it. The placeholder goes.
    case twin(Int)
    /// Into the placeholder's slot. `removingTwin`: the same message, already
    /// loaded with nothing confirmed between the two — either slot is in
    /// order, and the placeholder's keeps it in order with the user's other
    /// sends. The twin goes.
    case placeholder(removingTwin: Int?)
    /// Out of order in the placeholder's slot: the placeholder goes, and the
    /// message goes in at `to` among the rows left: just after the last
    /// confirmed message at or before its time, else just before the first.
    case move(to: Int)
    /// Nowhere: from before the oldest message loaded, with older history
    /// left to page in. Shown, it would sit above a hole that paging (which
    /// goes on from the oldest row) never fills. The placeholder goes, and
    /// paging up finds the message in its place.
    case drop

    /// `rows` are the loaded messages in order, the placeholder at
    /// `placeholderAt`; ids that aren't all digits are placeholders' (their
    /// nonces). Times compare as the ISO strings the server sends.
    static func of(
        id: String, createdAt: String, placeholderAt phIdx: Int,
        in rows: [(id: String, createdAt: String)], hasMoreOlder: Bool
    ) -> ConfirmedLanding {
        func confirmed(_ row: (id: String, createdAt: String)) -> Bool {
            !row.id.isEmpty && row.id.allSatisfy(\.isNumber)
        }
        if let twin = rows.indices.first(where: { $0 != phIdx && rows[$0].id == id }) {
            let between = twin < phIdx ? rows[(twin + 1)..<phIdx] : rows[(phIdx + 1)..<twin]
            return between.contains(where: confirmed) ? .twin(twin) : .placeholder(removingTwin: twin)
        }
        if hasMoreOlder, let oldest = rows.first(where: confirmed), createdAt < oldest.createdAt {
            return .drop
        }
        let above = rows[..<phIdx].last(where: confirmed)
        let below = rows[(phIdx + 1)...].first(where: confirmed)
        if (above.map { $0.createdAt <= createdAt } ?? true),
           (below.map { $0.createdAt >= createdAt } ?? true) {
            return .placeholder(removingTwin: nil)
        }
        var rest = rows
        rest.remove(at: phIdx)
        if let after = rest.lastIndex(where: { confirmed($0) && $0.createdAt <= createdAt }) {
            return .move(to: after + 1)
        }
        return .move(to: rest.firstIndex(where: confirmed) ?? rest.count)
    }
}
