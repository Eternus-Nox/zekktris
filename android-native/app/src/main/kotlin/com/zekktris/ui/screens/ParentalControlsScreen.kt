package com.zekktris.ui.screens

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Cancel
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.ChevronRight
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.zekktris.AppState
import com.zekktris.AppStore
import com.zekktris.data.EmailVerification
import com.zekktris.data.FamilyOutcome
import com.zekktris.data.model.FamilyUser
import com.zekktris.ui.components.Avatar
import com.zekktris.ui.components.FilledTextField
import com.zekktris.ui.components.ResendVerificationResult
import com.zekktris.ui.components.ScreenScaffold
import com.zekktris.ui.components.SectionLabel
import com.zekktris.ui.components.rememberResendVerification
import com.zekktris.ui.theme.ZkInk
import com.zekktris.ui.theme.ZkSans
import com.zekktris.ui.theme.ZkStatus
import com.zekktris.ui.theme.ZkTheme

@Composable
fun ParentalControlsScreen(store: AppStore, state: AppState) {
    var managingChild by remember { mutableStateOf<FamilyUser?>(null) }
    // A child, and who wants to be another guardian of it.
    var allowing by remember { mutableStateOf<Pair<FamilyUser, FamilyUser>?>(null) }
    // Accepting a child's request was refused until this account's email
    // address is confirmed. Kept until an accept goes through, so the way out
    // is still on screen when they come back from confirming it.
    var confirmEmailFirst by rememberSaveable { mutableStateOf(false) }
    LaunchedEffect(Unit) { store.loadFamily() }

    val child = managingChild
    if (child != null) {
        BackHandler { managingChild = null }
        ChildControlsScreen(store, state, child) { managingChild = null }
        return
    }

    // The server's reason for a refused write, which the lists alone can't
    // show (they're refreshed either way). The application context, since the
    // answer can land after this screen has gone.
    val appContext = LocalContext.current.applicationContext
    fun report(outcome: FamilyOutcome) {
        if (outcome is FamilyOutcome.Refused) {
            android.widget.Toast.makeText(appContext, outcome.message, android.widget.Toast.LENGTH_LONG).show()
        }
    }
    fun acceptChild(u: FamilyUser) = store.familyAcceptChild(u.id) { outcome ->
        when (outcome) {
            FamilyOutcome.ConfirmEmailFirst -> confirmEmailFirst = true
            FamilyOutcome.Done -> confirmEmailFirst = false
            is FamilyOutcome.Refused -> report(outcome)
        }
    }
    fun remove(u: FamilyUser) = store.familyRemove(u.id, ::report)

    val fam = state.family
    ScreenScaffold("Parental Controls", onBack = { store.closeRailPage() }) {
        Column(
            Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(20.dp),
        ) {
            if (state.loadingFamily && fam == null) {
                Box(Modifier.fillMaxWidth().padding(top = 40.dp), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(color = ZkTheme.palette.accent)
                }
                return@Column
            }

            if (fam?.restrictedHeavily == true) {
                Banner(
                    "Your account is restricted until a parent or guardian is linked. Enter their email below to ask them to supervise your account.",
                    ZkStatus.danger,
                )
            } else if (fam?.graceActive == true) {
                val days = fam.graceDaysRemaining ?: 0
                Banner(
                    "Link a parent or guardian within $days ${if (days == 1) "day" else "days"} to keep full access.",
                    ZkStatus.warning,
                )
            }

            AskingSection(
                fam?.children.orEmpty().flatMap { child -> child.askingGuardians.map { child to it } },
                allow = { allowing = it },
                decline = { (child, adult) -> store.familyAnswerGuardian(child.id, adult.id, allow = false, ::report) },
            )
            allowing?.let { (child, adult) ->
                ConfirmDialog(
                    title = "Let ${adult.name} supervise ${child.name}?",
                    body = "They can read ${child.name}'s direct messages, set limits, block servers and answer requests, just like you. You can't remove them afterwards.",
                    confirm = "Allow",
                    onDismiss = { allowing = null },
                    onConfirm = {
                        allowing = null
                        store.familyAnswerGuardian(child.id, adult.id, allow = true, ::report)
                    },
                )
            }
            fam?.incomingChildRequests?.let {
                FamilySection(
                    "ASKING YOU TO SUPERVISE THEM", it, accept = ::acceptChild, remove = ::remove, manage = null,
                    notice = if (confirmEmailFirst) ({ ConfirmEmailToAccept(store) }) else null,
                )
            }
            FamilySection("REQUESTS TO ACCEPT", fam?.incomingRequests.orEmpty(), accept = { u -> store.familyAcceptLink(u.id, ::report) }, remove = ::remove, manage = null)

            // Read-only summary of the viewer's own restrictions when they are
            // themselves supervised (iOS restrictionsCard).
            fam?.restrictions?.let { RestrictionsCard(it) }

            // Child invites a guardian. Shown to any minor, or anyone in grace,
            // restricted, already supervised, or with a pending guardian invite.
            val showGuardianInvite = fam != null && (
                fam.isMinor == true ||
                fam.graceActive == true ||
                fam.restrictedHeavily == true ||
                fam.supervisedBy.isNotEmpty() ||
                !fam.outgoingParentRequests.isNullOrEmpty()
            )
            if (showGuardianInvite) {
                LinkField(
                    label = "LINK A GUARDIAN",
                    description = "Enter a parent or guardian's email and we'll ask them to supervise your account. Or ask them to send a request to your username from their own account (Parental Controls → Supervise a child account).",
                    placeholder = "guardian@email.com",
                    buttonLabel = "Invite",
                    onSubmit = { email, done ->
                        store.familyRequestParent(email) { outcome -> report(outcome); done(outcome == FamilyOutcome.Done) }
                    },
                )
            }
            // Parent supervises a child.
            if (fam?.isMinor != true) {
                LinkField(
                    label = "SUPERVISE A CHILD ACCOUNT",
                    description = null,
                    placeholder = "child's username",
                    buttonLabel = "Request",
                    onSubmit = { username, done ->
                        store.familyRequestLink(username) { outcome -> report(outcome); done(outcome == FamilyOutcome.Done) }
                    },
                )
            }

            fam?.outgoingParentRequests?.let {
                FamilySection(
                    "GUARDIAN INVITES SENT", it, accept = null, remove = ::remove, manage = null,
                    note = { u -> if (u.waitsForGuardian) "You both agreed. Waiting for your guardian's yes" else null },
                )
            }
            FamilySection("SUPERVISED BY", fam?.supervisedBy.orEmpty(), accept = null, remove = ::remove, manage = null)
            FamilySection(
                "CHILDREN YOU SUPERVISE", fam?.children.orEmpty(), accept = null, remove = ::remove, manage = { managingChild = it },
                note = { u -> if (u.guardians.isEmpty()) null else "Also supervised by " + u.guardians.joinToString(" and ") { it.name } },
            )
            FamilySection(
                "PENDING REQUESTS", fam?.outgoingRequests.orEmpty(), accept = null, remove = ::remove, manage = null,
                note = { u -> if (u.waitsForGuardian) "Waiting for a guardian of ${u.name} to agree" else null },
            )
        }
    }
}

/** A button that takes a block back, or why there is none. */
@Composable
fun UnlessGuarded(state: AppState, button: @Composable () -> Unit) {
    if (state.mayUnblock) button()
    else Text("Only your guardian can unblock", color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 12.sp)
}

@Composable
private fun Banner(text: String, color: Color) {
    Text(
        text,
        color = ZkInk.ink1,
        fontFamily = ZkSans,
        fontSize = 13.sp,
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(color.copy(alpha = 0.15f))
            .border(1.dp, color.copy(alpha = 0.4f), RoundedCornerShape(12.dp))
            .padding(12.dp),
    )
}

@Composable
private fun RestrictionsCard(r: com.zekktris.data.model.ChildRestrictions) {
    val p = ZkTheme.palette
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text("YOUR ACCOUNT IS SUPERVISED", color = p.accent3, fontFamily = ZkSans, fontWeight = FontWeight.Bold, fontSize = 11.sp)
        Column(
            Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(p.bg2).padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            RestrictionRow("Add friends", r.canAddFriends)
            RestrictionRow("Remove friends", r.canRemoveFriends)
            RestrictionRow("Voice", r.allowVoice)
            RestrictionRow("Video", r.allowVideo)
            RestrictionRow("Streaming", r.allowStream)
            RestrictionRow("Create servers", r.allowCreateGuild)
        }
    }
}

@Composable
private fun RestrictionRow(label: String, allowed: Boolean) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        Icon(
            if (allowed) Icons.Filled.CheckCircle else Icons.Filled.Cancel,
            contentDescription = null,
            tint = if (allowed) ZkStatus.online else ZkInk.ink4,
            modifier = Modifier.size(15.dp),
        )
        Text(label, color = ZkInk.ink2, fontFamily = ZkSans, fontSize = 13.sp, modifier = Modifier.padding(start = 8.dp))
    }
}

/**
 * Accepting a child's request was refused because this account's email address
 * isn't confirmed yet. The emailed link opens the web app, where they sign in
 * to confirm, so this says as much and sends the link again (the one from
 * sign-up may be long expired). Styled as the screen's other banners.
 */
@Composable
private fun ConfirmEmailToAccept(store: AppStore) {
    val p = ZkTheme.palette
    val resend = rememberResendVerification(store)
    val color = ZkStatus.warning
    Column(
        Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(color.copy(alpha = 0.15f))
            .border(1.dp, color.copy(alpha = 0.4f), RoundedCornerShape(12.dp))
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Text(EmailVerification.CONFIRM_TO_ACCEPT, color = ZkInk.ink1, fontFamily = ZkSans, fontSize = 13.sp)
        Text(
            resend.label,
            color = Color.White,
            fontFamily = ZkSans,
            fontWeight = FontWeight.SemiBold,
            fontSize = 13.sp,
            modifier = Modifier
                .clip(RoundedCornerShape(10.dp))
                .background(p.accent.copy(alpha = if (resend.busy) 0.4f else 1f))
                .clickable(enabled = !resend.busy) { resend.send() }
                .padding(horizontal = 14.dp, vertical = 11.dp),
        )
        ResendVerificationResult(resend)
    }
}

/** [onSubmit] gets the trimmed value and a `done` to call with whether the
 *  server took it. The field empties only then, so a refused entry stays to be
 *  fixed, and the button waits for the answer so one entry isn't sent twice. */
@Composable
private fun LinkField(
    label: String,
    description: String?,
    placeholder: String,
    buttonLabel: String,
    onSubmit: (value: String, done: (sent: Boolean) -> Unit) -> Unit,
) {
    val p = ZkTheme.palette
    var value by remember { mutableStateOf("") }
    var sending by remember { mutableStateOf(false) }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        SectionLabel(label)
        if (description != null) {
            Text(description, color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 12.sp)
        }
        Row(verticalAlignment = Alignment.CenterVertically) {
            FilledTextField(value, { value = it }, placeholder, Modifier.weight(1f))
            Spacer(Modifier.width(8.dp))
            val enabled = value.isNotBlank() && !sending
            Text(
                buttonLabel,
                color = Color.White,
                fontFamily = ZkSans,
                fontWeight = FontWeight.SemiBold,
                fontSize = 13.sp,
                modifier = Modifier
                    .clip(RoundedCornerShape(10.dp))
                    .background(p.accent.copy(alpha = if (enabled) 1f else 0.4f))
                    .then(
                        if (enabled) {
                            Modifier.clickable {
                                val submitted = value.trim()
                                sending = true
                                onSubmit(submitted) { sent ->
                                    sending = false
                                    // Only if they haven't started on another entry meanwhile.
                                    if (sent && value.trim() == submitted) value = ""
                                }
                            }
                        } else Modifier,
                    )
                    .padding(horizontal = 14.dp, vertical = 11.dp),
            )
        }
    }
}

/** Who wants to be another guardian of a child: it takes a yes from here. */
@Composable
private fun AskingSection(
    all: List<Pair<FamilyUser, FamilyUser>>,
    allow: (Pair<FamilyUser, FamilyUser>) -> Unit,
    decline: (Pair<FamilyUser, FamilyUser>) -> Unit,
) {
    if (all.isEmpty()) return
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        SectionLabel("ASKING TO BE ANOTHER GUARDIAN")
        all.forEach { asking ->
            val (child, adult) = asking
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Avatar(url = adult.avatarUrl, name = adult.name, size = 36.dp)
                Column(Modifier.padding(start = 10.dp).weight(1f)) {
                    Text(adult.name, color = ZkInk.ink1, fontFamily = ZkSans, fontSize = 15.sp)
                    Text(
                        (adult.username?.let { "@$it, " } ?: "") + "for ${child.name}",
                        color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 12.sp,
                    )
                }
                Text("Allow", color = ZkStatus.online, fontFamily = ZkSans, fontWeight = FontWeight.SemiBold, fontSize = 13.sp, modifier = Modifier.clickable { allow(asking) })
                Spacer(Modifier.width(12.dp))
                Icon(Icons.Filled.Close, "Decline", tint = ZkInk.ink3, modifier = Modifier.size(18.dp).clickable { decline(asking) })
            }
        }
    }
}

@Composable
private fun FamilySection(
    title: String,
    users: List<FamilyUser>,
    accept: ((FamilyUser) -> Unit)?,
    remove: (FamilyUser) -> Unit,
    manage: ((FamilyUser) -> Unit)?,
    /** Shown under the title, above the rows it concerns. */
    notice: (@Composable () -> Unit)? = null,
    /** A second line under the name. */
    note: ((FamilyUser) -> String?)? = null,
) {
    if (users.isEmpty()) return
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        SectionLabel(title)
        notice?.invoke()
        users.forEach { u ->
            Row(
                Modifier
                    .fillMaxWidth()
                    .then(if (manage != null) Modifier.clickable { manage(u) } else Modifier),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Avatar(url = u.avatarUrl, name = u.name, size = 36.dp)
                Column(Modifier.padding(start = 10.dp).weight(1f)) {
                    Text(u.name, color = ZkInk.ink1, fontFamily = ZkSans, fontSize = 15.sp)
                    note?.invoke(u)?.let { Text(it, color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 12.sp) }
                }
                if (accept != null) {
                    Text("Accept", color = ZkStatus.online, fontFamily = ZkSans, fontWeight = FontWeight.SemiBold, fontSize = 13.sp, modifier = Modifier.clickable { accept(u) })
                    Spacer(Modifier.width(12.dp))
                    Icon(Icons.Filled.Close, "Decline", tint = ZkInk.ink3, modifier = Modifier.size(18.dp).clickable { remove(u) })
                } else {
                    Text("Remove", color = ZkStatus.danger, fontFamily = ZkSans, fontSize = 13.sp, modifier = Modifier.clickable { remove(u) })
                }
                if (manage != null) {
                    Spacer(Modifier.width(8.dp))
                    Icon(Icons.Filled.ChevronRight, null, tint = ZkInk.ink4, modifier = Modifier.size(18.dp))
                }
            }
        }
    }
}
