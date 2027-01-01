package com.zekktris.data

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.io.IOException

/** "/" in a chat's text box. The website's are in apps/web/test/botCommands.test.ts. */
class SlashCommandsTest {
    private fun command(name: String, botId: String = "1") =
        GuildCommand(id = "$botId-$name", botId = botId, botName = "Bot $botId", name = name, description = name)

    @Test fun `the name is looked for only at the very start`() {
        assertEquals("", SlashCommands.typedName("/"))
        assertEquals("pi", SlashCommands.typedName("/Pi"))
        assertEquals("remind-me_2", SlashCommands.typedName("/remind-me_2"))
        for (text in listOf("", "a /pi", " /pi", "//", "/pi ", "/pi x", "/pi\n", "/usr/bin", "/é", "/" + "a".repeat(33))) {
            assertNull(text, SlashCommands.typedName(text))
        }
    }

    @Test fun `each name once, and no bot if two have it`() {
        val all = listOf(command("roll"), command("ping"), command("pin", "2"), command("ping", "2"), command("ping", "3"))
        assertEquals(listOf("pin" to "Bot 2", "ping" to ""), SlashCommands.matching(all, "pi").map { it.name to it.botName })
        assertEquals(3, SlashCommands.matching(all, "").size)
        assertEquals(emptyList<GuildCommand>(), SlashCommands.matching(all, "x"))
        assertEquals("Bot 1", SlashCommands.matching(listOf(command("ping"), command("ping")), "").single().botName)
        assertEquals(8, SlashCommands.matching((0..19).map { command("c$it") }, "c").size)
    }

    @Test fun `the app's own win`() {
        assertEquals(emptyList<GuildCommand>(), SlashCommands.matching(SlashCommands.own.map { command(it.name) }, ""))
        for (one in SlashCommands.own) {
            assertNull(SlashCommands.call("/${one.name} something"))
            assertNotEquals("/${one.name} something", SlashCommands.transform("/${one.name} something", "Sam"))
        }
        assertEquals(listOf("shrug", "spoiler"), SlashCommands.own("s").map { it.name })
    }

    @Test fun `what is a call, and what stays a message`() {
        assertEquals(SlashCommands.Call("ping", ""), SlashCommands.call("/ping"))
        assertEquals(SlashCommands.Call("roll", "2d6\nplease"), SlashCommands.call("  /ROLL  2d6\nplease "))
        for (text in listOf("/shrug", "ping", "!ping", "/", "/ ping", "/usr/bin", "say /ping", "/é")) assertNull(text, SlashCommands.call(text))
    }

    @Test fun `the own commands change the text`() {
        fun said(text: String) = SlashCommands.transform(text, "Sam")
        assertEquals("*Sam waves*", said("/me waves"))
        assertEquals("||it ends||", said("/SPOILER it ends"))
        assertEquals("¯\\_(ツ)_/¯", said("/shrug"))
        assertEquals("calm down ┬─┬ ノ( ゜-゜ノ)", said("/unflip calm down"))
        for (text in listOf("/me", "/me ", " /shrug", "/roll 2d6", "hello /me", "/usr/bin")) assertEquals(text, said(text))
    }

    // ── The list ──

    @Test fun `it is asked for again only when it is old`() = runBlocking {
        var clock = 0L
        var times = 0
        val list = BotCommands(this, { clock }) { times++; listOf(command("c$times")) }
        list.ask("1").await()
        clock += 9_000
        assertEquals(listOf("c1"), list.ask("1").await().map { it.name })
        assertEquals(1, times)
        clock += 2_000
        list.ask("1").await()
        assertEquals(2, times)
        assertEquals(listOf("c2"), list.of("1").map { it.name })
    }

    @Test fun `without an answer those from before count, and the next one asks again`() = runBlocking {
        var clock = 0L
        var times = 0
        val list = BotCommands(this, { clock }) { if (++times > 1) throw IOException("gone") else listOf(command("roll")) }
        list.ask("1").await()
        clock += 11_000
        assertEquals(listOf("roll"), list.ask("1").await().map { it.name })
        list.ask("1").await()
        assertEquals(3, times)
    }

    @Test fun `another server's commands never show`() = runBlocking {
        val late = CompletableDeferred<List<GuildCommand>>()
        val list = BotCommands(this, { 0 }) { if (it == "1") late.await() else listOf(command("ping")) }
        val first = list.ask("1")
        list.ask("2").await()
        late.complete(listOf(command("roll")))
        first.await()
        assertEquals(listOf("ping"), list.of("2").map { it.name })
        assertEquals(emptyList<GuildCommand>(), list.of("1"))
        list.forget()
        assertEquals(emptyList<GuildCommand>(), list.of("2"))
    }
}
