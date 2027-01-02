package com.zekktris.data

/** Links in the text of a message: what belongs to one, and where it leads. */
object MessageLinks {
    private val address = Regex("https?://[^\\s<>\"${HiddenText.SIGN}]+")
    private val code = Regex("[A-Za-z0-9_-]+")

    /**
     * The link that begins at [at], without the full stop or bracket of the
     * sentence around it, like the preview under the message. A bracket that was
     * opened inside the link is part of it. [markers]: the styles it stands in
     * (`**`, `*`, …), which end there and not in the link.
     */
    fun at(text: String, at: Int, markers: List<String> = emptyList()): String? {
        var link = address.matchAt(text, at)?.value ?: return null
        for (marker in markers) if (marker.length > 1) link = link.substringBefore(marker)
        while (true) {
            val last = link.last()
            val isOutside = last in ".,;!?" || last.toString() in markers ||
                last == ')' && link.count { it == ')' } > link.count { it == '(' }
            if (!isOutside) break
            link = link.dropLast(1)
        }
        return link.takeUnless { it.endsWith("://") }
    }

    /** The code of an invite to this server ([origin]): the app has a page of its own for it. */
    fun inviteCode(link: String, origin: String): String? =
        link.takeIf { it.startsWith("$origin/invite/") }?.removePrefix("$origin/invite/")?.takeIf { code.matches(it) }
}
