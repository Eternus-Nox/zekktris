package com.zekktris.data

import com.zekktris.ChannelOrderEntry
import com.zekktris.data.model.Channel

/**
 * A server's channels in the order its list shows them, and dragging in it:
 * what a finger is over, and what letting go there changes. The web app
 * (lib/useChannelDragReorder.ts) and the iPhone app (ChannelMoves.swift) follow
 * the same rule. ChannelMovesTest pins it.
 */
class ChannelMoves(channels: List<Channel>) {
    /** What a finger is over. */
    sealed interface Spot {
        /** The upper or lower half of a row or heading. */
        data class On(val id: String, val upper: Boolean) : Spot

        /** The end of a category, or (null) of the channels outside of any. */
        data class End(val category: String?) : Spot
    }

    /** Where letting go puts what is dragged. */
    sealed interface Landing {
        data class Before(val id: String) : Landing

        /** Behind a category: behind all that is in it. */
        data class After(val id: String) : Landing

        data class Into(val category: String) : Landing
        data class Last(val category: String?) : Landing
    }

    /** What shows a landing: a line at a height, or a heading that lights up. */
    sealed interface Mark {
        data class Line(val y: Float) : Mark
        data class Heading(val category: String) : Mark
    }

    /** From where to where a row or heading reaches. */
    data class Span(val top: Float, val bottom: Float) {
        val middle get() = (top + bottom) / 2

        fun awayFrom(y: Float) = maxOf(top - y, y - bottom, 0f)
    }

    val categories = channels.filter { it.isCategory }.sortedWith(byPlace)

    // Threads belong to their channel, which shows them itself.
    private val groups = channels.filter { !it.isCategory && !it.isThread }.sortedWith(byPlace).groupBy { it.parentId }

    private val byId = channels.associateBy { it.id }

    /** The channels in a category, or (null) those outside of any. */
    fun within(category: String?): List<Channel> = groups[category].orEmpty()

    operator fun get(id: String): Channel? = byId[id]

    private fun isCategory(id: String) = byId[id]?.isCategory == true

    /** Whether the channels that are in both lists are shown in the same order. */
    fun sameOrder(other: ChannelMoves) = shown(other) == other.shown(this)

    /** All that is shown, from top to bottom, of what is in the [other] list, too. */
    private fun shown(other: ChannelMoves): List<String> =
        (within(null) + categories.flatMap { listOf(it) + within(it.id) }).map { it.id }.filter { it in other.byId }

    /**
     * What a finger at [y] is over: the nearest of what is shown. [spans] are
     * the rows and headings on the screen. The [gap] above a heading's name is
     * the end of the group before it.
     */
    fun spot(y: Float, spans: Map<String, Span>, gap: Float): Spot? {
        val places = mutableListOf<Pair<Span, Spot>>()
        fun add(id: String, span: Span) {
            places += span to Spot.On(id, upper = y < span.middle)
        }
        fun addRows(category: String?) = within(category).forEach { row -> spans[row.id]?.let { add(row.id, it) } }

        addRows(null)
        var before: String? = null
        for (heading in categories) {
            spans[heading.id]?.let {
                places += it.copy(bottom = it.top + gap) to Spot.End(before)
                add(heading.id, it.copy(top = it.top + gap))
            }
            addRows(heading.id)
            before = heading.id
        }
        return places.minByOrNull { (span, _) -> span.awayFrom(y) }?.second
    }

    /** What letting go of [source] there means. Null: nothing. */
    fun landing(source: Channel, spot: Spot): Landing? {
        if (source.isCategory) return landingOfCategory(source, spot)
        return when (spot) {
            is Spot.End -> Landing.Last(spot.category)
            is Spot.On -> when {
                spot.id == source.id -> null
                isCategory(spot.id) -> Landing.Into(spot.id)
                spot.upper -> Landing.Before(spot.id)
                else -> Landing.After(spot.id)
            }
        }
    }

    /** A category stays whole: it goes before another one, or behind all that is in it. */
    private fun landingOfCategory(source: Channel, spot: Spot): Landing? {
        val category = when (spot) {
            is Spot.End -> spot.category
            is Spot.On -> if (isCategory(spot.id)) spot.id else byId[spot.id]?.parentId
        }
        val first = categories.firstOrNull()?.id
        return when {
            category == source.id -> null
            category == null -> first?.takeIf { it != source.id }?.let { Landing.Before(it) }
            spot == Spot.On(category, upper = true) -> Landing.Before(category)
            else -> Landing.After(category)
        }
    }

    /** The rows that get another place when [source] lands there. None if that place is gone meanwhile. */
    fun changes(source: Channel, landing: Landing): List<ChannelOrderEntry> {
        val (beside, category) = when (landing) {
            is Landing.Before -> landing.id to byId[landing.id]?.parentId
            is Landing.After -> landing.id to byId[landing.id]?.parentId
            is Landing.Into -> null to landing.category
            is Landing.Last -> null to landing.category
        }
        (beside ?: category)?.let { if (it !in byId) return emptyList() }
        val siblings = if (source.isCategory) categories else within(category)
        val group = siblings.filterTo(mutableListOf()) { it.id != source.id }
        val at = group.indexOfFirst { it.id == beside }
        group.add(if (at < 0) group.size else if (landing is Landing.After) at + 1 else at, source)

        if (category == source.parentId) return renumbered(group, category)
        return renumbered(within(source.parentId).filter { it.id != source.id }, source.parentId) + renumbered(group, category)
    }

    private fun renumbered(group: List<Channel>, category: String?) = group.mapIndexedNotNull { i, channel ->
        val moved = channel.parentId != category
        if (!moved && (channel.position ?: 0) == i) null
        else ChannelOrderEntry(channel.id, i, category.takeIf { moved }, moved)
    }

    /** What shows where it would land. Between two categories the line is in the middle of the [gap]. */
    fun mark(landing: Landing, spans: Map<String, Span>, gap: Float): Mark? {
        fun lastRow(category: String?) = within(category).lastOrNull()?.let { spans[it.id] }
        fun lower(id: String) = if (isCategory(id)) gap / 2 else 0f
        return when (landing) {
            is Landing.Before -> spans[landing.id]?.let { Mark.Line(it.top + lower(landing.id)) }
            is Landing.After -> (lastRow(landing.id) ?: spans[landing.id])?.let { Mark.Line(it.bottom + lower(landing.id)) }
            is Landing.Into -> Mark.Heading(landing.category)
            is Landing.Last ->
                lastRow(landing.category)?.let { Mark.Line(it.bottom) }
                    ?: landing.category?.let { Mark.Heading(it) }
                    ?: categories.firstOrNull()?.let { spans[it.id] }?.let { Mark.Line(it.top) }
        }
    }

    companion object {
        /** The order in which channels, or categories, stand next to each other. */
        val byPlace: Comparator<Channel> = compareBy({ it.position ?: 0 }, { it.id.length }, { it.id })
    }
}
