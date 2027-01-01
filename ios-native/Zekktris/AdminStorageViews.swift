import SwiftUI

/// Admin → Storage: what is on the disk, and whose it is. The server measures
/// the disk in the background and answers with the last measurement, so what
/// is on the screen stays there while new numbers are on their way. What it
/// says and which answers count is in AdminStorage.swift.
struct AdminStorageTab: View {
    @EnvironmentObject private var store: AppStore
    @State private var desk: StorageDesk
    @State private var previewing: StorageItem?
    @State private var isSearching = false
    private static let list = "list"

    init(api: APIClient) { _desk = State(initialValue: StorageDesk(api: api)) }

    var body: some View {
        // "5 minutes ago" grows older by itself.
        TimelineView(.periodic(from: .now, by: 60)) { _ in
            ScrollViewReader { reader in
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        overview(now: .now)
                        VStack(alignment: .leading, spacing: 12) {
                            if desk.knowsOwners {
                                Picker("What to list", selection: $desk.part) {
                                    ForEach(StorageDesk.Part.allCases, id: \.self) { Text($0.rawValue) }
                                }
                                .pickerStyle(.segmented)
                            }
                            switch desk.shownPart {
                            case .servers: weights(desk.servers)
                            case .users: weights(desk.users)
                            case .files:
                                StorageFilesView(desk: desk, files: desk.files, now: .now) { previewing = $0 }
                            }
                        }
                        // (Tall enough to get to the top with a single row in it.)
                        .frame(minHeight: isSearching ? 420 : 0, alignment: .top)
                        .id(Self.list)
                    }
                    .padding(.horizontal, 12).padding(.top, 4).padding(.bottom, 24)
                }
                .scrollDismissesKeyboard(.interactively)
                .environment(\.isSearchingStorage, $isSearching)
                .onChange(of: isSearching) {
                    // What is found would lie under the keyboard.
                    if isSearching { withAnimation { reader.scrollTo(Self.list, anchor: .top) } }
                }
            }
        }
        .onAppear {
            desk.say = { [store] in store.notice = $0 }
            desk.complain = { [store] in store.errorText = $0 }
        }
        .onChange(of: desk.shownPart, initial: true) { Task { await desk.loadShown() } }
        .onChange(of: desk.meter.version, initial: true) { old, new in
            desk.loadDisk()
            if old != new { Task { await desk.loadShown() } }
        }
        .task(id: desk.isMeasuring) { await desk.watchMeasuring() }
        .sheet(item: $previewing) { StorageItemPreview(item: $0) }
    }

    private func weights(_ list: StorageDesk.Weights) -> some View {
        StorageWeightsView(list: list, now: .now) { desk.showFiles(of: $0, list.query.of) }
            // Its own for each: what was typed for the servers isn't for people.
            .id(list.query.of)
    }

    // MARK: Overview

    @ViewBuilder
    private func overview(now: Date) -> some View {
        if let status = desk.meter.status {
            HStack(spacing: 6) {
                Text(StorageText.measured(status, now: now)).foregroundColor(Theme.ink3)
                Text("·").foregroundColor(Theme.ink3)
                if status.measuring {
                    ProgressView().controlSize(.mini).tint(Theme.ink2)
                    Text("Measuring…").foregroundColor(Theme.ink2)
                } else {
                    Button { desk.measureAgain() } label: {
                        Text("Measure again").foregroundColor(Theme.accent).frame(minHeight: 32).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
            .font(.zkSans(12))
            .frame(minHeight: 32)
            .padding(.horizontal, 4)
        }
        if let disk = desk.disk {
            HStack(alignment: .top, spacing: 8) {
                number("On the disk", disk.totalBytes, StorageText.counted(disk.totalCount, "file"))
                number("Unused", disk.unusedBytes, StorageText.counted(disk.unusedCount, "file"))
            }
            let kinds = StorageText.kinds(disk.kinds ?? [:])
            if !kinds.isEmpty {
                VStack(spacing: 6) {
                    ForEach(kinds, id: \.name) { kind in
                        HStack {
                            Text(kind.name).foregroundColor(Theme.ink3)
                            Spacer()
                            Text(kind.value).foregroundColor(Theme.ink2).monospacedDigit()
                        }
                        .font(.zkSans(12))
                        .accessibilityElement(children: .combine)
                    }
                }
                .padding(12)
                .background(Theme.bg2).clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            }
        } else if desk.isFirstTime {
            StorageNote("The files are being measured for the first time. This can take a few minutes.")
        } else if let problem = desk.diskProblem {
            StorageFailure(text: problem) { Task { await desk.loadAgain() } }
        } else {
            ProgressView().tint(Theme.accent).frame(maxWidth: .infinity).padding(.vertical, 24)
        }
    }

    private func number(_ label: String, _ bytes: Int, _ detail: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label).font(.zkSans(13)).foregroundColor(Theme.ink3)
            Text(StorageText.bytes(bytes)).font(.zkSans(22, weight: .bold)).foregroundColor(Theme.ink1)
                .lineLimit(1).minimumScaleFactor(0.6)
            Text(detail).font(.zkSans(11)).foregroundColor(Theme.ink3)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .background(Theme.bg2).clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .accessibilityElement(children: .combine)
    }
}

/// What the page has loaded, and what somebody does with it.
@MainActor @Observable
final class StorageDesk {
    typealias Weights = StorageList<StorageWeightQuery, StorageWeights>
    typealias Files = StorageList<StorageFileQuery, StorageListing>
    enum Part: String, CaseIterable { case servers = "Servers", users = "Users", files = "Files" }

    var part = Part.servers
    let meter: StorageMeter
    let servers: Weights, users: Weights, files: Files
    private(set) var disk: StorageOverview.OnDisk?
    private(set) var diskProblem: String?
    /// Being compressed or deleted right now.
    private(set) var busy: Set<String> = []
    private(set) var sweeping = false
    /// An older server only knows the files.
    private(set) var knowsOwners = true

    @ObservationIgnored var say: (String) -> Void = { _ in }
    @ObservationIgnored var complain: (String) -> Void = { _ in }
    @ObservationIgnored private let api: APIClient
    @ObservationIgnored private var diskOrder = AnswerOrder()

    init(api: APIClient) {
        self.api = api
        let meter = StorageMeter()
        self.meter = meter
        func weights(_ of: StorageSide) -> Weights {
            Weights(StorageWeightQuery(of: of)) { query, page in
                let question = meter.ask()
                let answer = try await api.adminStorageWeights(query, page: page)
                meter.note(question, answer)
                return answer
            }
        }
        servers = weights(.servers)
        users = weights(.users)
        files = Files(StorageFileQuery()) { query, page in
            let question = meter.ask()
            let answer = try await api.adminStorageItems(query, page: page)
            meter.note(question, answer)
            return answer
        }
    }

    var shownPart: Part { knowsOwners ? part : .files }
    var isMeasuring: Bool { meter.status?.measuring == true }
    var isFirstTime: Bool { meter.status.map { $0.measuring && $0.measuredAt == nil } ?? false }

    func loadShown() async {
        switch shownPart {
        case .servers: await servers.load(.all)
        case .users: await users.load(.all)
        case .files: await files.load(.all)
        }
        if [servers.problem, users.problem].contains(where: { ($0?.error as? APIError)?.status == 404 }) { knowsOwners = false }
    }

    func loadDisk() {
        let mine = diskOrder.ask()
        diskProblem = nil
        Task {
            let question = meter.ask()
            do {
                let answer = try await api.adminStorage()
                guard diskOrder.take(mine) else { return }
                meter.note(question, answer)
                disk = answer.storage.onDisk
            } catch {
                if diskOrder.isLast(mine) { diskProblem = error.localizedDescription }
            }
        }
    }

    func showFiles(of row: StorageWeight, _ side: StorageSide) {
        part = .files
        files.show { $0 = $0.all(of: .init(of: side, id: row.id, name: row.name)) }
    }

    // MARK: Measuring

    func measureAgain() {
        meter.say(measuring: true)
        Task {
            do {
                try await api.adminMeasureStorage()
                // An answer from before it began may have come meanwhile.
                meter.say(measuring: true)
            } catch {
                meter.say(measuring: false)
                complain(error.localizedDescription)
            }
        }
    }

    /// Asks every three seconds whether the new numbers are there.
    func watchMeasuring() async {
        while isMeasuring {
            do { try await Task.sleep(for: .seconds(3)) } catch { return }
            let question = meter.ask()
            // (The next one may do better.)
            if let answer = try? await api.adminStorageWeights(StorageWeightQuery(of: .servers), page: 1) {
                meter.note(question, answer)
            }
        }
    }

    // MARK: Files

    /// (A file stays marked as busy until the list without it is there.)
    func loadAgain() async {
        loadDisk()
        await loadShown()
    }

    private func work(on item: StorageItem, _ work: @escaping () async throws -> String) {
        guard busy.insert(item.id).inserted else { return }
        Task {
            do {
                say(try await work())
                await loadAgain()
            } catch {
                complain(error.localizedDescription)
                // It came into use since: show that.
                if (error as? APIError)?.status == 409 { await loadAgain() }
            }
            busy.remove(item.id)
        }
    }

    func compress(_ item: StorageItem) {
        work(on: item) { [api] in StorageText.compressed(try await api.adminCompressStorageItem(id: item.id)) }
    }

    func delete(_ item: StorageItem) {
        work(on: item) { [api] in
            try await api.adminDeleteStorageItem(id: item.id, shownUnused: !item.referenced)
            return "File deleted"
        }
    }

    func cleanUpUnused() {
        guard !sweeping else { return }
        sweeping = true
        Task {
            do {
                say("Removed \(StorageText.counted(try await api.adminStorageGc().deleted, "unused file"))")
                await loadAgain()
            } catch { complain(error.localizedDescription) }
            sweeping = false
        }
    }
}

// MARK: - Servers and users

private struct StorageWeightsView: View {
    let list: StorageDesk.Weights
    let now: Date
    let open: (StorageWeight) -> Void

    private var isServers: Bool { list.query.of == .servers }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                StorageSearchField(prompt: isServers ? "Search servers" : "Search people", search: list.query.search) { text in
                    list.show { $0.search = text }
                }
                StorageSortMenu(selection: list.query.sort, label: \.label) { sort in list.show { $0.sort = sort } }
            }
            StorageProblem(list: list, of: .all)
            let rows = list.rows
            if let top = list.pages.first {
                Text(StorageText.counted(top.total, isServers ? "server" : "user")).foregroundColor(Theme.ink1)
                    .font(.zkSans(13, weight: .semibold))
                + Text(top.measuredAt == nil ? "" : " · \(StorageText.bytes(top.bytes)) · \(StorageText.counted(top.files, "file"))")
                    .font(.zkSans(13)).foregroundColor(Theme.ink3)
                LazyVStack(spacing: 8) {
                    ForEach(rows) { row in
                        Button { open(row) } label: {
                            StorageWeightRow(row: row, isServer: isServers, largest: top.largestBytes,
                                             isMeasured: top.measuredAt != nil, now: now)
                        }
                        .buttonStyle(.plain)
                        .accessibilityHint("Shows the files")
                    }
                }
                .opacity(list.isBehind ? 0.6 : 1)
                if rows.isEmpty {
                    StorageNote(list.query.search.isEmpty ? "Nobody here yet." : "Nothing fits “\(list.query.search)”.")
                }
            }
            StorageListEnd(list: list)
            StorageNote("A file sent in a server counts for the server and for the person who sent it, so the two lists add up to more than what is on the disk. Files in direct chats count only for the person.")
        }
    }
}

private struct StorageWeightRow: View {
    let row: StorageWeight
    let isServer: Bool
    let largest: Int
    let isMeasured: Bool
    let now: Date

    var body: some View {
        HStack(spacing: 10) {
            Avatar(url: row.imageUrl, name: row.name, size: 40, squircle: isServer, toneId: row.id)
                .opacity(row.gone ? 0.5 : 1)
            VStack(alignment: .leading, spacing: 5) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(row.name)
                        .font(.zkSans(15, weight: .medium)).foregroundColor(row.gone ? Theme.ink3 : Theme.ink1)
                        .lineLimit(1)
                    if let who = StorageText.who(row) {
                        Text(who).font(.zkSans(12)).foregroundColor(Theme.ink3).lineLimit(1)
                    }
                    if row.isBot == true {
                        Text("BOT").font(.zkSans(9, weight: .bold)).foregroundColor(Theme.ink2)
                            .padding(.horizontal, 4).padding(.vertical, 1)
                            .background(Theme.bg3).clipShape(RoundedRectangle(cornerRadius: 3))
                            .fixedSize()
                    }
                    Spacer(minLength: 4)
                    Text(isMeasured ? StorageText.bytes(row.bytes) : "…")
                        .font(.zkSans(14, weight: .semibold)).foregroundColor(Theme.ink1).monospacedDigit()
                        .fixedSize()
                }
                Capsule().fill(Theme.bg3)
                    .overlay(alignment: .leading) {
                        GeometryReader { room in
                            Capsule().fill(row.gone ? Theme.ink3 : Theme.accent)
                                .frame(width: room.size.width * StorageText.share(row.bytes, of: largest))
                        }
                    }
                    .frame(height: 5)
                    .accessibilityHidden(true)
                Text(StorageText.about(row, isMeasured: isMeasured, now: now))
                    .font(.zkSans(11)).foregroundColor(Theme.ink3)
                    .lineLimit(2).multilineTextAlignment(.leading)
            }
        }
        .padding(10)
        .background(Theme.bg2).clipShape(RoundedRectangle(cornerRadius: 10))
        .contentShape(Rectangle())
    }
}

// MARK: - Files

private struct StorageFilesView: View {
    let desk: StorageDesk
    let files: StorageDesk.Files
    let now: Date
    let preview: (StorageItem) -> Void
    /// Asked about last: its name stays while the question fades away.
    @State private var deleting: StorageItem?
    @State private var askingToDelete = false
    @State private var askingToSweep = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let owner = files.query.owner { ownerChip(owner) }
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    kindChip(nil)
                    ForEach(StorageKind.allCases, id: \.self) { kindChip($0) }
                }
                .padding(.horizontal, 12)
            }
            .padding(.horizontal, -12)
            HStack(spacing: 8) {
                StorageSearchField(prompt: "Search by file name", search: files.query.search) { text in
                    files.show { $0.search = text }
                }
                StorageSortMenu(selection: files.query.sort, label: \.label) { sort in files.show { $0.sort = sort } }
            }
            StorageProblem(list: files, of: .all)
            let rows = files.rows
            if let top = files.pages.first {
                HStack {
                    Text("\(StorageText.counted(top.total, "file")) · \(StorageText.bytes(top.filteredBytes))")
                        .font(.zkSans(13)).foregroundColor(Theme.ink2)
                    Spacer()
                    if files.query.owner == nil, top.unusedCount > 0 {
                        Button { askingToSweep = true } label: {
                            Text(desk.sweeping ? "Cleaning up…" : "Clean up unused")
                                .font(.zkSans(13, weight: .medium)).foregroundColor(Theme.accent)
                                .frame(minHeight: 32).contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(desk.sweeping)
                        .alert("Delete \(StorageText.counted(top.unusedCount, "unused file")) (\(StorageText.bytes(top.unusedBytes)))?",
                               isPresented: $askingToSweep) {
                            Button("Delete", role: .destructive) { desk.cleanUpUnused() }
                            Button("Cancel", role: .cancel) {}
                        } message: {
                            Text("Files from the last hour stay.")
                        }
                    }
                }
                LazyVStack(spacing: 8) {
                    ForEach(rows) { row($0) }
                }
                .opacity(files.isBehind ? 0.6 : 1)
                .alert(deleting.map { StorageText.deleteQuestion($0, owner: files.query.owner) } ?? "",
                       isPresented: $askingToDelete, presenting: deleting) { item in
                    Button("Delete", role: .destructive) { desk.delete(item) }
                    Button("Cancel", role: .cancel) {}
                } message: { Text(StorageText.deleteWarning($0)) }
                if rows.isEmpty { StorageNote("No files here.") }
            }
            StorageListEnd(list: files)
        }
    }

    private func ownerChip(_ owner: StorageFileQuery.Owner) -> some View {
        HStack(spacing: 0) {
            Text("Files of \(owner.name)").font(.zkSans(13)).foregroundColor(Theme.ink1).lineLimit(1)
                .padding(.leading, 12)
            Button { files.show { $0.owner = nil } } label: {
                Image(systemName: "xmark").font(.system(size: 11, weight: .bold)).foregroundColor(Theme.ink2)
                    .frame(width: 40, height: 36).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Show all files")
        }
        .background(Theme.accent.opacity(0.15)).clipShape(Capsule())
        .overlay(Capsule().strokeBorder(Theme.accent.opacity(0.4), lineWidth: 1))
    }

    private func kindChip(_ kind: StorageKind?) -> some View {
        let isOn = files.query.kind == kind
        return Button { files.show { $0.kind = kind } } label: {
            HStack(spacing: 5) {
                Text(kind?.label ?? "All")
                if let counts = files.pages.first?.categoryCounts {
                    Text(StorageText.number(StorageText.files(of: kind, in: counts)))
                        .foregroundColor(isOn ? .white.opacity(0.75) : Theme.ink3).monospacedDigit()
                }
            }
            .font(.zkSans(13, weight: isOn ? .semibold : .regular))
            .foregroundColor(isOn ? .white : Theme.ink2)
            .padding(.horizontal, 12).padding(.vertical, 6)
            .background(isOn ? Theme.accent : Theme.bg2)
            .clipShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(isOn ? .isSelected : [])
    }

    private func row(_ item: StorageItem) -> some View {
        let isBusy = desk.busy.contains(item.id)
        let hasName = item.filename?.isEmpty == false
        return HStack(spacing: 0) {
            Button { preview(item) } label: {
                HStack(spacing: 10) {
                    Image(systemName: icon(item)).font(.system(size: 16)).foregroundColor(Theme.ink3).frame(width: 24)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(StorageText.name(of: item, owner: files.query.owner))
                            .font(.zkSans(14)).foregroundColor(hasName ? Theme.ink1 : Theme.ink3)
                            .lineLimit(1).truncationMode(.middle)
                        HStack(spacing: 6) {
                            Text(StorageText.bytes(item.sizeBytes)).foregroundColor(Theme.ink2).monospacedDigit()
                            if item.referenced {
                                Text(StorageKind(rawValue: item.category)?.label ?? item.category)
                            } else {
                                Text("UNUSED").font(.zkSans(9, weight: .bold)).foregroundColor(Theme.plasmaAmber)
                                    .padding(.horizontal, 5).padding(.vertical, 1)
                                    .background(Theme.plasmaAmber.opacity(0.15)).clipShape(Capsule())
                            }
                            if let made = item.mtimeMs {
                                Text(StorageText.ago(Date(timeIntervalSince1970: made / 1000), now: now))
                            }
                        }
                        .font(.zkSans(11)).foregroundColor(Theme.ink3).lineLimit(1)
                    }
                    Spacer(minLength: 4)
                }
                .padding(.leading, 10).padding(.vertical, 10)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            // The server says nothing of it, so there is nothing to see.
            .allowsHitTesting(hasName)
            if isBusy {
                ProgressView().controlSize(.small).tint(Theme.ink3).frame(width: 44, height: 44)
            } else {
                if item.compressed == false {
                    tool("arrow.down.right.and.arrow.up.left", "Compress", Theme.ink2) { desk.compress(item) }
                }
                tool("trash", "Delete", Theme.danger) {
                    deleting = item
                    askingToDelete = true
                }
            }
        }
        .padding(.trailing, 4)
        .background(Theme.bg2).clipShape(RoundedRectangle(cornerRadius: 10))
    }

    private func tool(_ symbol: String, _ label: String, _ color: Color, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol).font(.system(size: 14)).foregroundColor(color)
                .frame(width: 40, height: 44).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }

    private func icon(_ item: StorageItem) -> String {
        switch StorageKind(rawValue: item.category) {
        case .avatar, .banner: return "person.crop.square.fill"
        case .emoji, .sticker: return SmileySymbol.filled
        default: return "doc.fill"
        }
    }
}

// MARK: - Parts of both

private struct StorageNote: View {
    let text: String
    init(_ text: String) { self.text = text }

    var body: some View {
        Text(text).font(.zkSans(12)).foregroundColor(Theme.ink3)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 4)
    }
}

private extension EnvironmentValues {
    /// Somebody is typing what they look for.
    @Entry var isSearchingStorage: Binding<Bool> = .constant(false)
}

/// Asks a moment after the last letter, not for every one.
private struct StorageSearchField: View {
    let prompt: String
    let search: String
    let look: (String) -> Void
    @State private var typed: String
    @FocusState private var isFocused: Bool
    @Environment(\.isSearchingStorage) private var isSearching

    init(prompt: String, search: String, look: @escaping (String) -> Void) {
        self.prompt = prompt
        self.search = search
        self.look = look
        _typed = State(initialValue: search)
    }

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: "magnifyingglass").font(.system(size: 13)).foregroundColor(Theme.ink3)
            TextField(prompt, text: $typed)
                .font(.zkSans(15)).foregroundColor(Theme.ink1)
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
                .submitLabel(.search)
                .focused($isFocused)
            if !typed.isEmpty {
                Button { typed = "" } label: {
                    Image(systemName: "xmark.circle.fill").font(.system(size: 15)).foregroundColor(Theme.ink3)
                        .frame(width: 28, height: 20).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Clear")
            }
        }
        .padding(10).background(Theme.bg2).clipShape(RoundedRectangle(cornerRadius: 10))
        .onChange(of: isFocused) { isSearching.wrappedValue = isFocused }
        .task(id: typed) {
            let text = String(typed.trimmingCharacters(in: .whitespacesAndNewlines).prefix(100))
            guard text != search else { return }
            do { try await Task.sleep(for: .milliseconds(250)) } catch { return }
            look(text)
        }
    }
}

private struct StorageSortMenu<Sort: Hashable & CaseIterable>: View where Sort.AllCases: RandomAccessCollection {
    let selection: Sort
    let label: (Sort) -> String
    let choose: (Sort) -> Void

    var body: some View {
        Menu {
            Picker("Sort", selection: Binding(get: { selection }, set: choose)) {
                ForEach(Sort.allCases, id: \.self) { Text(label($0)).tag($0) }
            }
        } label: {
            Image(systemName: "arrow.up.arrow.down").font(.system(size: 15)).foregroundColor(Theme.ink2)
                .frame(width: 20, height: 20)
                .padding(10).background(Theme.bg2).clipShape(RoundedRectangle(cornerRadius: 10))
        }
        .accessibilityLabel("Sort: \(label(selection))")
    }
}

/// Where somebody looks: above the rows, or where "Show more" was.
private struct StorageProblem<Query: Equatable, Page: StoragePage>: View {
    let list: StorageList<Query, Page>
    let of: StoragePages.Wanted

    var body: some View {
        if let problem = list.problem, problem.of == of {
            StorageFailure(text: problem.error.localizedDescription) { Task { await list.load(of) } }
        }
    }
}

private struct StorageFailure: View {
    let text: String
    let tryAgain: () -> Void

    var body: some View {
        HStack(spacing: 8) {
            Text(text).foregroundColor(Theme.danger)
            Button(action: tryAgain) {
                Text("Try again").foregroundColor(Theme.accent).frame(minHeight: 32).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
        .font(.zkSans(13)).padding(.horizontal, 4)
    }
}

/// Below the rows: more of them, or that the first are on their way.
private struct StorageListEnd<Query: Equatable, Page: StoragePage>: View {
    let list: StorageList<Query, Page>

    var body: some View {
        if list.problem != nil {
            StorageProblem(list: list, of: .more)
        } else if list.pages.isEmpty {
            ProgressView().tint(Theme.accent).frame(maxWidth: .infinity).padding(.vertical, 24)
        } else if list.hasMore {
            Button { Task { await list.load(.more) } } label: {
                Text(list.loading == .more ? "Loading…" : "Show more")
                    .font(.zkSans(14, weight: .medium)).foregroundColor(Theme.accent)
                    .frame(maxWidth: .infinity).padding(.vertical, 10).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(list.loading != nil)
        }
    }
}

// MARK: - One file

/// Images render inline (served from /cdn/<id>/<filename>); of other files
/// there is only what is known about them.
private struct StorageItemPreview: View {
    let item: StorageItem
    @Environment(\.dismiss) private var dismiss

    private var fileURL: URL? {
        // The full filename, "<key>/<name>" for newer uploads: .urlPathAllowed
        // keeps its slash, so this is /cdn/<id>/<key>/<name>.
        guard let name = item.filename,
              let encoded = name.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed)
        else { return nil }
        return assetURL("/cdn/\(item.id)/\(encoded)")
    }
    private var isImage: Bool {
        let f = (item.format ?? (item.filename as NSString?)?.pathExtension ?? "").lowercased()
        return ["png", "jpg", "jpeg", "gif", "webp", "heic", "bmp"].contains(f)
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 14) {
                    if isImage, let url = fileURL {
                        AsyncImage(url: url) { phase in
                            switch phase {
                            case .success(let image):
                                image.resizable().scaledToFit()
                            case .failure:
                                VStack(spacing: 6) {
                                    Image(systemName: "eye.slash")
                                        .font(.system(size: 26)).foregroundColor(Theme.ink4)
                                    Text("Couldn't load preview")
                                        .font(.zkSans(13)).foregroundColor(Theme.ink3)
                                }
                                .frame(height: 180)
                            default:
                                ProgressView().tint(Theme.accent).frame(height: 180)
                            }
                        }
                        .frame(maxWidth: .infinity)
                        .background(Theme.bg0)
                        .clipShape(RoundedRectangle(cornerRadius: 12))
                    } else {
                        VStack(spacing: 8) {
                            Image(systemName: "doc")
                                .font(.system(size: 40, weight: .light)).foregroundColor(Theme.ink3)
                            Text("No inline preview for this format")
                                .font(.zkSans(13)).foregroundColor(Theme.ink3)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 36)
                        .background(Theme.bg2)
                        .clipShape(RoundedRectangle(cornerRadius: 12))
                    }

                    VStack(spacing: 0) {
                        metaRow("Name", StorageText.name(of: item, owner: nil))
                        Divider().overlay(Theme.line)
                        metaRow("Kind", StorageKind(rawValue: item.category)?.label ?? item.category)
                        Divider().overlay(Theme.line)
                        metaRow("Size", StorageText.bytes(item.sizeBytes))
                        if let f = item.format {
                            Divider().overlay(Theme.line)
                            metaRow("Format", f.uppercased())
                        }
                        Divider().overlay(Theme.line)
                        metaRow("In use", item.referenced ? "Yes" : "No")
                        if item.compressed == true {
                            Divider().overlay(Theme.line)
                            metaRow("Compressed", "Yes")
                        }
                    }
                    .background(Theme.bg2)
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                }
                .padding(14)
            }
            .background(Theme.bg1.ignoresSafeArea())
            .navigationTitle("Preview").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button { dismiss() } label: { Image(systemName: "chevron.left").font(.system(size: 20, weight: .semibold)).foregroundColor(Theme.ink2).frame(width: 44, height: 44).contentShape(Rectangle()) }.accessibilityLabel("Close") } }
        }
    }

    private func metaRow(_ label: String, _ value: String) -> some View {
        HStack {
            Text(label).font(.zkSans(13)).foregroundColor(Theme.ink3)
            Spacer()
            Text(value).font(.zkSans(13, weight: .medium)).foregroundColor(Theme.ink1)
                .lineLimit(1).truncationMode(.middle)
        }
        .padding(.horizontal, 12).padding(.vertical, 10)
    }
}
