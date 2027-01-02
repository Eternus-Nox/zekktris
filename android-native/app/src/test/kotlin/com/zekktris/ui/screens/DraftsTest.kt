package com.zekktris.ui.screens

import android.content.SharedPreferences
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Test

class DraftsTest {
    @Test
    fun `what a send gave back is above what has been typed since`() {
        assertEquals("one\ntwo", Drafts.above("one", "two"))
        assertEquals("one", Drafts.above("one", " "))
        assertEquals("two", Drafts.above("", "two"))
        assertEquals("the same words once", "one", Drafts.above("one", "one"))
        assertEquals("", Drafts.above("", ""))
    }

    @Test
    fun `drafts from before leave the file that goes into backups`() {
        val before = Kept("zk.draft.1" to "older", "zk.draft.back.2" to "given back", "zk.theme" to "dark")
        val now = Kept("zk.draft.1" to "newer")
        Drafts.move(before, now)
        assertEquals(mapOf("zk.theme" to "dark"), before.all)
        assertEquals(mapOf("zk.draft.1" to "newer", "zk.draft.back.2" to "given back"), now.all)
    }

    @Test
    fun `no draft is lost when the new file can't be written`() {
        val before = Kept("zk.draft.1" to "half a thought")
        Drafts.move(before, Kept().apply { full = true })
        assertEquals(mapOf("zk.draft.1" to "half a thought"), before.all)
    }

    @Test
    fun `no backup takes the drafts along`() {
        fun times(file: String) = File("src/main/res/xml/$file").readText().split("path=\"zk_drafts.xml\"").size - 1
        assertEquals(1, times("backup_rules.xml"))
        assertEquals("for the cloud and from phone to phone", 2, times("data_extraction_rules.xml"))
    }
}

/** Settings that are only in memory. */
private class Kept(vararg at: Pair<String, String>) : SharedPreferences {
    private val kept = at.toMap(mutableMapOf<String, Any?>())
    var full = false

    override fun getAll() = kept.toMap()
    override fun contains(key: String) = key in kept
    override fun getString(key: String, or: String?) = kept[key] as String? ?: or
    override fun edit() = object : SharedPreferences.Editor {
        private val changes = mutableListOf<() -> Unit>()
        override fun putString(key: String, value: String?) = apply { changes += { kept[key] = value } }
        override fun remove(key: String) = apply { changes += { kept -= key } }
        override fun commit() = !full && true.also { changes.forEach { it() } }
        override fun apply() { commit() }
        override fun putStringSet(key: String, values: Set<String>?) = error("unused")
        override fun putInt(key: String, value: Int) = error("unused")
        override fun putLong(key: String, value: Long) = error("unused")
        override fun putFloat(key: String, value: Float) = error("unused")
        override fun putBoolean(key: String, value: Boolean) = error("unused")
        override fun clear() = error("unused")
    }
    override fun getStringSet(key: String, or: Set<String>?) = error("unused")
    override fun getInt(key: String, or: Int) = error("unused")
    override fun getLong(key: String, or: Long) = error("unused")
    override fun getFloat(key: String, or: Float) = error("unused")
    override fun getBoolean(key: String, or: Boolean) = error("unused")
    override fun registerOnSharedPreferenceChangeListener(l: SharedPreferences.OnSharedPreferenceChangeListener) = Unit
    override fun unregisterOnSharedPreferenceChangeListener(l: SharedPreferences.OnSharedPreferenceChangeListener) = Unit
}
