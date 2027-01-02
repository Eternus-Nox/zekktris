package com.zekktris.data

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.async
import kotlinx.serialization.Serializable

/** A command that a server's bot has registered. */
@Serializable
data class GuildCommand(
    val id: String,
    val botId: String,
    val botName: String = "",
    val name: String,
    val description: String? = null,
)

@Serializable data class GuildCommandsWrap(val commands: List<GuildCommand> = emptyList())

/** Who got a command, as the server answers. */
@Serializable data class CommandReceipt(val botName: String = "", val commandName: String = "")

/**
 * "/" in a chat's text box: the app's own commands, which only change the text,
 * and those of a server's bots, which go to the bot instead of into the channel.
 * The iPhone's are in SlashCommands.swift, the website's in
 * apps/web/src/lib/botCommands.ts and slashCommands.ts.
 */
object SlashCommands {
    data class Own(val name: String, val usage: String, val description: String)

    val own = listOf(
        Own("me", "/me <action>", "Send an action — *you wave*"),
        Own("shrug", "/shrug [text]", "Append $SHRUG"),
        Own("tableflip", "/tableflip [text]", "Append (╯°□°)╯︵ ┻━┻"),
        Own("unflip", "/unflip [text]", "Append ┬─┬ ノ( ゜-゜ノ)"),
        Own("spoiler", "/spoiler <text>", "Hide text behind a spoiler"),
    )
    private val ownNames = own.map { it.name }.toSet()

    /** The most of a server's commands that are offered at once. */
    private const val MOST_SHOWN = 8

    private val beingTyped = Regex("/([A-Za-z0-9_-]{0,32})")
    private val command = Regex("/([A-Za-z0-9_-]{1,32})(?:\\s+([\\s\\S]*))?")

    /** The name being typed, "" right after the slash. Null: this is no command,
     *  or its name is finished. */
    fun typedName(text: String): String? = beingTyped.matchEntire(text)?.groupValues?.get(1)?.lowercase()

    fun own(typed: String): List<Own> = own.filter { it.name.startsWith(typed) }

    /** The bots' commands that begin like this, each name once. If two bots have
     *  the same one, the server decides whose it is, so neither is named. */
    fun matching(commands: List<GuildCommand>, typed: String): List<GuildCommand> =
        commands.filter { it.name.startsWith(typed) && it.name !in ownNames }
            .groupBy { it.name }.values
            .map { same -> if (same.all { it.botId == same[0].botId }) same[0] else same[0].copy(botName = "") }
            .sortedBy { it.name }
            .take(MOST_SHOWN)

    data class Call(val name: String, val argText: String)

    /** "/roll 2d6" as a call, whether or not a bot here knows it. Null: an
     *  ordinary message, or one of the app's own. */
    fun call(text: String): Call? {
        val (name, words) = command.matchEntire(text.trim())?.destructured ?: return null
        return Call(name.lowercase(), words.trim()).takeIf { it.name !in ownNames }
    }

    /** The app's own commands on the outgoing text. Anything else stays as it is. */
    fun transform(input: String, speaker: String): String {
        val (name, words) = command.matchEntire(input)?.destructured ?: return input
        val arg = words.trim()
        fun after(sign: String) = if (arg.isEmpty()) sign else "$arg $sign"
        return when (name.lowercase()) {
            "me" -> if (arg.isEmpty()) input else "*$speaker $arg*"
            "shrug" -> after(SHRUG)
            "tableflip" -> after("(╯°□°)╯︵ ┻━┻")
            "unflip" -> after("┬─┬ ノ( ゜-゜ノ)")
            "spoiler" -> if (arg.isEmpty()) input else HiddenText.hiding(arg)
            else -> input
        }
    }
}

/** The commands of a server's bots, asked for at the first "/" and again at one
 *  that comes later than [FRESH_MS]. */
class BotCommands(
    private val scope: CoroutineScope,
    private val now: () -> Long,
    private val load: suspend (guildId: String) -> List<GuildCommand>,
) {
    private class Asked(val at: Long, val answer: Deferred<List<GuildCommand>>)

    private var server by mutableStateOf<String?>(null)
    private var known by mutableStateOf(emptyList<GuildCommand>())
    private var asked: Asked? = null

    fun of(guildId: String): List<GuildCommand> = if (guildId == server) known else emptyList()

    /** Without an answer, those known from before: a command must not land in
     *  the channel because of one failed request. */
    fun ask(guildId: String): Deferred<List<GuildCommand>> {
        if (server != guildId) {
            forget()
            server = guildId
        }
        asked?.let { if (now() - it.at < FRESH_MS) return it.answer }
        val at = now()
        val answer = scope.async {
            val found = runCatching { load(guildId) }.getOrNull()
            when {
                server != guildId -> found.orEmpty()
                found != null -> found.also { known = it }
                else -> known.also { if (asked?.at == at) asked = null }
            }
        }
        asked = Asked(at, answer)
        return answer
    }

    /** Somebody else may sign in. */
    fun forget() {
        server = null
        known = emptyList()
        asked = null
    }

    private companion object { const val FRESH_MS = 10_000L }
}
