package com.zekktris.ui.screens

import android.net.Uri
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.InsertDriveFile
import androidx.compose.material.icons.filled.AccountBox
import androidx.compose.material.icons.filled.Cancel
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.CloseFullscreen
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.EmojiEmotions
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.SwapVert
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil.compose.AsyncImage
import coil.compose.AsyncImagePainter
import com.zekktris.AppStore
import com.zekktris.data.Config
import com.zekktris.data.StorageFileQuery
import com.zekktris.data.StorageFileSort
import com.zekktris.data.StorageItem
import com.zekktris.data.StorageKind
import com.zekktris.data.StorageList
import com.zekktris.data.StorageOverview
import com.zekktris.data.StoragePages
import com.zekktris.data.StorageSide
import com.zekktris.data.StorageSort
import com.zekktris.data.StorageText
import com.zekktris.data.StorageWeight
import com.zekktris.data.StorageWeightSort
import com.zekktris.ui.components.Avatar
import com.zekktris.ui.components.BottomSheet
import com.zekktris.ui.theme.ZkFx
import com.zekktris.ui.theme.ZkInk
import com.zekktris.ui.theme.ZkSans
import com.zekktris.ui.theme.ZkStatus
import com.zekktris.ui.theme.ZkTheme
import kotlinx.coroutines.delay
import java.time.Instant

/** Where the list begins, under the overview. */
private const val LIST_START = 1

/**
 * Admin > Storage: what is on the disk, and whose it is. The server measures the
 * disk in the background and answers with the last measurement, so what is on
 * the screen stays there while new numbers are on their way. What it says and
 * which answers count is in data/AdminStorage.kt. The model is the iPhone's
 * AdminStorageViews.swift.
 */
@Composable
internal fun AdminStorageTab(store: AppStore) {
    val scope = rememberCoroutineScope()
    val desk = rememberSaveable(saver = deskSaver(store, scope)) { StorageDesk(store, scope) }
    val list = rememberLazyListState()
    var isSearching by remember { mutableStateOf(false) }
    var previewing by remember { mutableStateOf<StorageItem?>(null) }
    var deleting by remember { mutableStateOf<StorageItem?>(null) }
    var isAskingToSweep by remember { mutableStateOf(false) }

    // "5 minutes ago" grows older by itself.
    var minute by remember { mutableIntStateOf(0) }
    LaunchedEffect(Unit) { while (true) { delay(60_000); minute++ } }
    val now = remember(minute, desk.meter.status) { Instant.now() }

    LaunchedEffect(desk.meter.version) { desk.loadDisk() }
    LaunchedEffect(desk.shownPart, desk.meter.version) { desk.loadShown() }
    LaunchedEffect(desk.isMeasuring) { desk.watchMeasuring() }
    LaunchedEffect(desk.shownPart) {
        // From far down in one list to the beginning of the other.
        if (list.firstVisibleItemIndex > LIST_START) list.scrollToItem(LIST_START)
    }
    // What is found would lie under the keyboard.
    LaunchedEffect(isSearching) { if (isSearching) list.animateScrollToItem(LIST_START) }

    Box(Modifier.fillMaxSize()) {
        LazyColumn(
            Modifier.fillMaxSize(), list,
            contentPadding = PaddingValues(start = 12.dp, end = 12.dp, top = 4.dp, bottom = 24.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            item("overview") { Overview(desk, now) }
            if (desk.knowsOwners) item("parts") { PartSwitch(desk.part) { desk.part = it } }
            val onSearching = { on: Boolean -> isSearching = on }
            when (desk.shownPart) {
                StorageDesk.Part.Servers -> weights(desk, desk.servers, now, onSearching)
                StorageDesk.Part.Users -> weights(desk, desk.users, now, onSearching)
                StorageDesk.Part.Files -> files(
                    desk, now, onSearching, onPreview = { previewing = it }, onDelete = { deleting = it },
                    onSweep = { isAskingToSweep = true },
                )
            }
            // (Tall enough to get to the top with a single row in it.)
            if (isSearching) item("room") { Spacer(Modifier.fillParentMaxHeight(0.8f)) }
        }
        NewsBar(desk, Modifier.align(Alignment.BottomCenter))
    }

    previewing?.let { StorageItemSheet(it) { previewing = null } }
    deleting?.let { item ->
        Question(
            StorageText.deleteQuestion(item, desk.files.query.owner), StorageText.deleteWarning(item),
            onNo = { deleting = null }, onDelete = { deleting = null; desk.delete(item) },
        )
    }
    desk.files.pages.firstOrNull()?.takeIf { isAskingToSweep }?.let { top ->
        Question(
            "Delete ${StorageText.counted(top.unusedCount, "unused file")} (${StorageText.bytes(top.unusedBytes)})?",
            "Files from the last hour stay.",
            onNo = { isAskingToSweep = false }, onDelete = { isAskingToSweep = false; desk.cleanUpUnused() },
        )
    }
}

// ── Overview ─────────────────────────────────────────────────────────────────

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun Overview(desk: StorageDesk, now: Instant) = Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
    val p = ZkTheme.palette
    desk.meter.status?.let { status ->
        FlowRow(
            Modifier.heightIn(min = 40.dp).padding(horizontal = 4.dp).semantics { liveRegion = LiveRegionMode.Polite },
            horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.Center,
        ) {
            val middle = Modifier.align(Alignment.CenterVertically)
            Text("${StorageText.measured(status, now)} ·", middle, color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 12.sp)
            if (status.measuring) {
                CircularProgressIndicator(middle.size(11.dp), color = ZkInk.ink2, strokeWidth = 1.5.dp)
                Text("Measuring…", middle, color = ZkInk.ink2, fontFamily = ZkSans, fontSize = 12.sp)
            } else {
                Link("Measure again", 12) { desk.measureAgain() }
            }
        }
    }
    val disk = desk.disk
    val problem = desk.diskProblem
    when {
        disk != null -> Disk(disk)
        desk.isFirstTime -> Note("The files are being measured for the first time. This can take a few minutes.")
        problem != null -> Failure(problem) { desk.tryAgain() }
        else -> Spinner()
    }
}

@Composable
private fun Disk(disk: StorageOverview.OnDisk) {
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Number("On the disk", disk.totalBytes, disk.totalCount, Modifier.weight(1f))
        Number("Unused", disk.unusedBytes, disk.unusedCount, Modifier.weight(1f))
    }
    val kinds = StorageText.kinds(disk.kinds)
    if (kinds.isEmpty()) return
    Column(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(ZkTheme.palette.bg2).padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        kinds.forEach { (name, value) ->
            Row(Modifier.semantics(mergeDescendants = true) {}) {
                Text(name, color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 12.sp, modifier = Modifier.weight(1f))
                Text(value, color = ZkInk.ink2, style = numbers(12))
            }
        }
    }
}

@Composable
private fun Number(label: String, bytes: Long, files: Int, modifier: Modifier) = Column(
    modifier.clip(RoundedCornerShape(12.dp)).background(ZkTheme.palette.bg2).padding(12.dp).semantics(mergeDescendants = true) {},
    verticalArrangement = Arrangement.spacedBy(2.dp),
) {
    Text(label, color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 13.sp)
    Text(StorageText.bytes(bytes), color = ZkInk.ink1, fontFamily = ZkSans, fontWeight = FontWeight.Bold, fontSize = 22.sp)
    Text(StorageText.counted(files, "file"), color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 11.sp)
}

@Composable
private fun PartSwitch(shown: StorageDesk.Part, onChoose: (StorageDesk.Part) -> Unit) = Row(
    Modifier.padding(vertical = 4.dp).fillMaxWidth().clip(RoundedCornerShape(10.dp)).background(ZkTheme.palette.bg3).padding(2.dp),
) {
    StorageDesk.Part.entries.forEach { part ->
        val isOn = part == shown
        Box(
            Modifier.weight(1f).clip(RoundedCornerShape(8.dp)).background(if (isOn) ZkTheme.palette.accent else Color.Transparent)
                .selectable(isOn, role = Role.Tab) { onChoose(part) }.padding(vertical = 10.dp),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                part.name, color = if (isOn) ZkTheme.palette.bg0 else ZkInk.ink2, fontFamily = ZkSans, fontSize = 13.sp,
                fontWeight = if (isOn) FontWeight.SemiBold else FontWeight.Normal,
            )
        }
    }
}

// ── Servers and users ────────────────────────────────────────────────────────

private fun LazyListScope.weights(desk: StorageDesk, list: WeightList, now: Instant, onSearching: (Boolean) -> Unit) {
    val side = list.query.of
    val isServers = side == StorageSide.Servers
    // Its own for each: what was typed for the servers isn't for people.
    item("search $side") {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            StorageSearchField(if (isServers) "Search servers" else "Search people", list.query.search, onSearching, Modifier.weight(1f)) {
                desk.show(list, list.query.copy(search = it))
            }
            SortMenu(list.query.sort, StorageWeightSort.entries) { desk.show(list, list.query.copy(sort = it)) }
        }
    }
    problem(list, "$side", StoragePages.Wanted.All) { desk.load(list, it) }
    list.pages.firstOrNull()?.let { top ->
        val isMeasured = top.measuredAt != null
        val rows = list.rows
        item("sum $side") {
            Row(Modifier.padding(horizontal = 4.dp)) {
                Text(StorageText.counted(top.total, if (isServers) "server" else "user"), color = ZkInk.ink1, fontFamily = ZkSans, fontWeight = FontWeight.SemiBold, fontSize = 13.sp)
                if (isMeasured) Text(" · ${StorageText.bytes(top.bytes)} · ${StorageText.counted(top.files, "file")}", color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 13.sp)
            }
        }
        items(rows, key = { "$side ${it.id}" }) { row ->
            WeightRow(row, isServers, top.largestBytes, isMeasured, now, Modifier.alpha(if (list.isBehind) 0.6f else 1f)) {
                desk.showFiles(row, side)
            }
        }
        if (rows.isEmpty()) item("none $side") {
            Note(if (list.query.search.isEmpty()) "Nobody here yet." else "Nothing fits “${list.query.search}”.")
        }
    }
    end(list, "$side") { desk.load(list, it) }
    item("note $side") {
        Note("A file sent in a server counts for the server and for the person who sent it, so the two lists add up to more than what is on the disk. Files in direct chats count only for the person.")
    }
}

@Composable
private fun WeightRow(
    row: StorageWeight, isServer: Boolean, largest: Long, isMeasured: Boolean, now: Instant, modifier: Modifier, onOpen: () -> Unit,
) {
    val p = ZkTheme.palette
    Row(
        modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).background(p.bg2).clickable(onClickLabel = "Show the files", onClick = onOpen).padding(10.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically,
    ) {
        Avatar(
            row.imageUrl, row.name, 40.dp, Modifier.alpha(if (row.gone) 0.5f else 1f),
            shape = if (isServer) RoundedCornerShape(12.dp) else CircleShape, toneId = row.id,
        )
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(5.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Row(Modifier.weight(1f), horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        row.name, color = if (row.gone) ZkInk.ink3 else ZkInk.ink1, fontFamily = ZkSans, fontWeight = FontWeight.Medium, fontSize = 15.sp,
                        maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(2f, fill = false),
                    )
                    StorageText.who(row)?.let {
                        Text(it, color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
                    }
                    if (row.isBot) Mark("BOT", ZkInk.ink2, p.bg3)
                }
                Text(if (isMeasured) StorageText.bytes(row.bytes) else "…", color = ZkInk.ink1, style = numbers(14, FontWeight.SemiBold), modifier = Modifier.padding(start = 6.dp))
            }
            Box(Modifier.fillMaxWidth().height(5.dp).clip(CircleShape).background(p.bg3)) {
                Box(Modifier.fillMaxWidth(StorageText.share(row.bytes, largest)).fillMaxHeight().clip(CircleShape).background(if (row.gone) ZkInk.ink3 else p.accent))
            }
            Text(StorageText.about(row, isMeasured, now), color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 11.sp)
        }
    }
}

// ── Files ────────────────────────────────────────────────────────────────────

private fun LazyListScope.files(
    desk: StorageDesk, now: Instant, onSearching: (Boolean) -> Unit,
    onPreview: (StorageItem) -> Unit, onDelete: (StorageItem) -> Unit, onSweep: () -> Unit,
) {
    val files = desk.files
    val query = files.query
    query.owner?.let { owner -> item("owner") { OwnerChip(owner) { desk.show(files, query.copy(owner = null)) } } }
    item("kinds") {
        val counts = files.pages.firstOrNull()?.categoryCounts
        Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            (listOf(null) + StorageKind.entries).forEach { kind ->
                KindChip(kind, counts, isOn = query.kind == kind) { desk.show(files, query.copy(kind = kind)) }
            }
        }
    }
    // (Another one when a server or person is chosen: what was typed is gone then.)
    item("search files ${query.owner?.id}") {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            StorageSearchField("Search by file name", query.search, onSearching, Modifier.weight(1f)) { desk.show(files, files.query.copy(search = it)) }
            SortMenu(query.sort, StorageFileSort.entries) { desk.show(files, query.copy(sort = it)) }
        }
    }
    problem(files, "files", StoragePages.Wanted.All) { desk.load(files, it) }
    files.pages.firstOrNull()?.let { top ->
        val rows = files.rows
        item("sum files") {
            Row(Modifier.fillMaxWidth().heightIn(min = 32.dp).padding(horizontal = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                Text("${StorageText.counted(top.total, "file")} · ${StorageText.bytes(top.filteredBytes)}", color = ZkInk.ink2, fontFamily = ZkSans, fontSize = 13.sp, modifier = Modifier.weight(1f))
                if (query.owner == null && top.unusedCount > 0) {
                    Link(if (desk.isSweeping) "Cleaning up…" else "Clean up unused", 13, enabled = !desk.isSweeping, onClick = onSweep)
                }
            }
        }
        items(rows, key = { "file ${it.id}" }) { item ->
            FileRow(
                item, query.owner, now, isBusy = item.id in desk.busy, Modifier.alpha(if (files.isBehind) 0.6f else 1f),
                onPreview = { onPreview(item) }, onCompress = { desk.compress(item) }, onDelete = { onDelete(item) },
            )
        }
        if (rows.isEmpty()) item("no files") { Note("No files here.") }
    }
    end(files, "files") { desk.load(files, it) }
}

@Composable
private fun OwnerChip(owner: StorageFileQuery.Owner, onClear: () -> Unit) {
    val p = ZkTheme.palette
    Row(
        Modifier.clip(CircleShape).background(p.accent.copy(alpha = 0.15f)).border(1.dp, p.accent.copy(alpha = 0.4f), CircleShape),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text("Files of ${owner.name}", color = ZkInk.ink1, fontFamily = ZkSans, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false).padding(start = 12.dp))
        Box(Modifier.size(width = 44.dp, height = 40.dp).clickable(onClick = onClear), contentAlignment = Alignment.Center) {
            Icon(Icons.Filled.Close, "Show all files", tint = ZkInk.ink2, modifier = Modifier.size(16.dp))
        }
    }
}

@Composable
private fun KindChip(kind: StorageKind?, counts: Map<String, Int>?, isOn: Boolean, onClick: () -> Unit) {
    val p = ZkTheme.palette
    val weight = if (isOn) FontWeight.SemiBold else FontWeight.Normal
    Row(
        Modifier.clip(CircleShape).background(if (isOn) p.accent else p.bg2).selectable(isOn, role = Role.Tab, onClick = onClick).padding(horizontal = 12.dp, vertical = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        Text(kind?.label ?: "All", color = if (isOn) Color.White else ZkInk.ink2, fontFamily = ZkSans, fontWeight = weight, fontSize = 13.sp)
        if (counts != null) Text(StorageText.number(StorageText.filesOf(kind, counts)), color = if (isOn) Color.White.copy(alpha = 0.75f) else ZkInk.ink3, style = numbers(13, weight))
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun FileRow(
    item: StorageItem, owner: StorageFileQuery.Owner?, now: Instant, isBusy: Boolean, modifier: Modifier,
    onPreview: () -> Unit, onCompress: () -> Unit, onDelete: () -> Unit,
) {
    val hasName = !item.filename.isNullOrEmpty()
    Row(
        modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).background(ZkTheme.palette.bg2).padding(end = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Row(
            // The server says nothing of one without a name, so there is nothing to see.
            Modifier.weight(1f).clickable(enabled = hasName, onClick = onPreview).padding(10.dp),
            horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(iconOf(item), null, tint = ZkInk.ink3, modifier = Modifier.size(20.dp))
            Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Text(StorageText.name(item, owner), color = if (hasName) ZkInk.ink1 else ZkInk.ink3, fontFamily = ZkSans, fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(StorageText.bytes(item.sizeBytes), color = ZkInk.ink2, style = numbers(11))
                    if (item.referenced) Text(StorageKind.of(item.category)?.label ?: item.category, color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 11.sp)
                    else Mark("UNUSED", ZkFx.plasmaAmber, ZkFx.plasmaAmber.copy(alpha = 0.15f))
                    item.mtimeMs?.let {
                        Text(StorageText.ago(Instant.ofEpochMilli(it.toLong()), now), color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 11.sp)
                    }
                }
            }
        }
        if (isBusy) {
            Box(Modifier.size(44.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator(Modifier.size(18.dp), color = ZkInk.ink3, strokeWidth = 2.dp) }
        } else {
            if (item.compressed == false) Tool(Icons.Filled.CloseFullscreen, "Compress", ZkInk.ink2, onCompress)
            Tool(Icons.Filled.Delete, "Delete", ZkStatus.danger, onDelete)
        }
    }
}

@Composable
private fun Tool(icon: ImageVector, label: String, color: Color, onClick: () -> Unit) =
    Box(Modifier.size(44.dp).clip(CircleShape).clickable(onClick = onClick), contentAlignment = Alignment.Center) {
        Icon(icon, label, tint = color, modifier = Modifier.size(18.dp))
    }

private fun iconOf(item: StorageItem): ImageVector = when (StorageKind.of(item.category)) {
    StorageKind.Avatar, StorageKind.Banner -> Icons.Filled.AccountBox
    StorageKind.Emoji, StorageKind.Sticker -> Icons.Filled.EmojiEmotions
    else -> Icons.AutoMirrored.Filled.InsertDriveFile
}

// ── Parts of both ────────────────────────────────────────────────────────────

/** Figures of one width, so that they stand under each other. */
private fun numbers(size: Int, weight: FontWeight = FontWeight.Normal) =
    TextStyle(fontFamily = ZkSans, fontSize = size.sp, fontWeight = weight, fontFeatureSettings = "tnum")

@Composable
private fun Note(text: String) =
    Text(text, color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 12.sp, modifier = Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 4.dp))

@Composable
private fun Mark(text: String, color: Color, ground: Color) = Text(
    text, color = color, fontFamily = ZkSans, fontWeight = FontWeight.Bold, fontSize = 9.sp, lineHeight = 12.sp,
    modifier = Modifier.clip(RoundedCornerShape(4.dp)).background(ground).padding(horizontal = 5.dp, vertical = 1.dp),
)

@Composable
private fun Link(text: String, size: Int, enabled: Boolean = true, onClick: () -> Unit) = Text(
    text, color = ZkTheme.palette.accent, fontFamily = ZkSans, fontWeight = FontWeight.Medium, fontSize = size.sp,
    modifier = Modifier.clip(RoundedCornerShape(8.dp)).clickable(enabled, role = Role.Button, onClick = onClick).padding(horizontal = 4.dp, vertical = 10.dp),
)

@Composable
private fun Spinner() = Box(Modifier.fillMaxWidth().padding(vertical = 24.dp), contentAlignment = Alignment.Center) {
    CircularProgressIndicator(color = ZkTheme.palette.accent)
}

/** Asks a moment after the last letter, not for every one. */
@Composable
private fun StorageSearchField(prompt: String, search: String, onSearching: (Boolean) -> Unit, modifier: Modifier, onLook: (String) -> Unit) {
    var typed by remember { mutableStateOf(search) }
    val focus = LocalFocusManager.current
    LaunchedEffect(typed) {
        val text = typed.trim().take(100)
        if (text == search) return@LaunchedEffect
        delay(250)
        onLook(text)
    }
    Row(
        modifier.clip(RoundedCornerShape(10.dp)).background(ZkTheme.palette.bg2).height(44.dp).padding(start = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(Icons.Filled.Search, null, tint = ZkInk.ink3, modifier = Modifier.padding(end = 8.dp).size(16.dp))
        BasicTextField(
            typed, { typed = it }, Modifier.weight(1f).onFocusChanged { onSearching(it.isFocused) },
            singleLine = true, textStyle = TextStyle(color = ZkInk.ink1, fontFamily = ZkSans, fontSize = 15.sp), cursorBrush = SolidColor(ZkTheme.palette.accent),
            keyboardOptions = KeyboardOptions(KeyboardCapitalization.None, autoCorrectEnabled = false, imeAction = ImeAction.Search),
            keyboardActions = KeyboardActions(onSearch = { focus.clearFocus() }),
            decorationBox = { inner ->
                if (typed.isEmpty()) Text(prompt, color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 15.sp, maxLines = 1)
                inner()
            },
        )
        if (typed.isNotEmpty()) Tool(Icons.Filled.Cancel, "Clear", ZkInk.ink3) { typed = "" }
    }
}

@Composable
private fun <S : StorageSort> SortMenu(chosen: S, all: List<S>, onChoose: (S) -> Unit) = Box {
    val p = ZkTheme.palette
    var isOpen by remember { mutableStateOf(false) }
    Box(Modifier.size(44.dp).clip(RoundedCornerShape(10.dp)).background(p.bg2).clickable { isOpen = true }, contentAlignment = Alignment.Center) {
        Icon(Icons.Filled.SwapVert, "Sort: ${chosen.label}", tint = ZkInk.ink2, modifier = Modifier.size(20.dp))
    }
    DropdownMenu(isOpen, { isOpen = false }, containerColor = p.bg3) {
        all.forEach { sort ->
            DropdownMenuItem(
                text = { Text(sort.label, color = ZkInk.ink1, fontFamily = ZkSans, fontSize = 15.sp) },
                onClick = { isOpen = false; onChoose(sort) },
                trailingIcon = { if (sort == chosen) Icon(Icons.Filled.Check, "Chosen", tint = p.accent, modifier = Modifier.size(18.dp)) },
            )
        }
    }
}

/** Why there are no others, where somebody looks: above the rows, or where "Show more" was. */
private fun LazyListScope.problem(list: StorageList<*, *, *>, name: String, of: StoragePages.Wanted, onLoad: (StoragePages.Wanted) -> Unit) {
    val problem = list.problem?.takeIf { it.of == of } ?: return
    item("problem $of $name") { Failure(problem.error.reason()) { onLoad(of) } }
}

@Composable
private fun Failure(text: String, onTryAgain: () -> Unit) = Row(Modifier.padding(horizontal = 4.dp), verticalAlignment = Alignment.CenterVertically) {
    Text(text, color = ZkStatus.danger, fontFamily = ZkSans, fontSize = 13.sp, modifier = Modifier.weight(1f, fill = false).padding(end = 4.dp))
    Link("Try again", 13, onClick = onTryAgain)
}

private fun LazyListScope.end(list: StorageList<*, *, *>, name: String, onLoad: (StoragePages.Wanted) -> Unit) {
    if (list.problem == null) item("end $name") { ListEnd(list, onLoad) } else problem(list, name, StoragePages.Wanted.More, onLoad)
}

/** Below the rows: more of them, or that the first are on their way. */
@Composable
private fun ListEnd(list: StorageList<*, *, *>, onLoad: (StoragePages.Wanted) -> Unit) {
    when {
        list.pages.isEmpty() -> Spinner()
        list.hasMore -> Text(
            if (list.loading == StoragePages.Wanted.More) "Loading…" else "Show more",
            color = ZkTheme.palette.accent, fontFamily = ZkSans, fontWeight = FontWeight.Medium, fontSize = 14.sp, textAlign = TextAlign.Center,
            modifier = Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp))
                .clickable(enabled = list.loading == null, role = Role.Button) { onLoad(StoragePages.Wanted.More) }.padding(vertical = 14.dp),
        )
    }
}

/** What became of something, for a moment. (A toast would cut the server's longer sentences off.) */
@Composable
private fun NewsBar(desk: StorageDesk, modifier: Modifier) {
    val news = desk.news ?: return
    LaunchedEffect(news) { delay(if (news.isBad) 5_000 else 2_500); desk.news = null }
    Text(
        news.text, color = if (news.isBad) ZkStatus.dangerSoft else ZkInk.ink1, fontFamily = ZkSans, fontSize = 14.sp, textAlign = TextAlign.Center,
        modifier = modifier.navigationBarsPadding().padding(16.dp).clip(RoundedCornerShape(12.dp)).background(ZkTheme.palette.bg3)
            .border(1.dp, ZkTheme.palette.line, RoundedCornerShape(12.dp)).padding(horizontal = 16.dp, vertical = 12.dp)
            .semantics { liveRegion = LiveRegionMode.Polite },
    )
}

@Composable
private fun Question(title: String, text: String, onNo: () -> Unit, onDelete: () -> Unit) = AlertDialog(
    onDismissRequest = onNo,
    title = { Text(title, color = ZkInk.ink1, fontFamily = ZkSans, fontSize = 18.sp) },
    text = { Text(text, color = ZkInk.ink2, fontFamily = ZkSans) },
    confirmButton = { TextButton(onDelete) { Text("Delete", color = ZkStatus.danger, fontFamily = ZkSans) } },
    dismissButton = { TextButton(onNo) { Text("Cancel", color = ZkInk.ink2, fontFamily = ZkSans) } },
    containerColor = ZkTheme.palette.bg2,
)

// ── One file ─────────────────────────────────────────────────────────────────

private val PICTURES = setOf("png", "jpg", "jpeg", "gif", "webp", "heic", "bmp")

/** A picture is shown (from /cdn/<id>/<filename>); of another file there is only
 *  what is known about it. */
@Composable
private fun StorageItemSheet(item: StorageItem, onDismiss: () -> Unit) = BottomSheet(onDismiss, ZkTheme.palette.bg1, opensFully = true) {
    val p = ZkTheme.palette
    val format = (item.format ?: item.filename?.substringAfterLast('.', ""))?.lowercase().orEmpty()
    Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 14.dp).navigationBarsPadding(), verticalArrangement = Arrangement.spacedBy(14.dp)) {
        var picture by remember(item.id) { mutableStateOf<AsyncImagePainter.State?>(null) }
        Box(Modifier.fillMaxWidth().heightIn(min = 160.dp).clip(RoundedCornerShape(12.dp)).background(p.bg2), contentAlignment = Alignment.Center) {
            when {
                format !in PICTURES -> Note("There is no preview for this kind of file.")
                picture is AsyncImagePainter.State.Error -> Note("The preview couldn't be loaded.")
                else -> {
                    AsyncImage(
                        // ("<key>/<name>": the slash stays one.)
                        Config.absoluteUrl("/cdn/${item.id}/${Uri.encode(item.filename, "/")}"), StorageText.name(item, null),
                        Modifier.fillMaxWidth().heightIn(max = 420.dp), onState = { picture = it }, contentScale = ContentScale.Fit,
                    )
                    if (picture !is AsyncImagePainter.State.Success) Spinner()
                }
            }
        }
        Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(p.bg2)) {
            Fact("Name", StorageText.name(item, null))
            Fact("Kind", StorageKind.of(item.category)?.label ?: item.category)
            Fact("Size", StorageText.bytes(item.sizeBytes))
            item.format?.let { Fact("Format", it.uppercase()) }
            Fact("In use", if (item.referenced) "Yes" else "No")
            if (item.compressed == true) Fact("Compressed", "Yes")
        }
        Spacer(Modifier.height(4.dp))
    }
}

@Composable
private fun Fact(label: String, value: String) = Row(
    Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 10.dp).semantics(mergeDescendants = true) {},
    horizontalArrangement = Arrangement.spacedBy(12.dp),
) {
    Text(label, color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 13.sp)
    Text(value, color = ZkInk.ink1, fontFamily = ZkSans, fontWeight = FontWeight.Medium, fontSize = 13.sp, textAlign = TextAlign.End, maxLines = 2, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
}
