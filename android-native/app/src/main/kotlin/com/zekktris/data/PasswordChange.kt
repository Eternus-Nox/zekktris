package com.zekktris.data

import kotlinx.coroutines.CancellationException

/**
 * Changing the password, and what has to follow it on this device.
 *
 * When the password changes, the server signs out every other session and
 * drops every push registration of the account, this device's own included:
 * one planted with a stolen token looks like any other. Nothing else would
 * register this device again before the next cold start, so the phone would
 * quietly stop getting notifications.
 */
object PasswordChange {
    /**
     * Run [change], then [registerPush] unless the server has refused it. An
     * answer that got lost on the way may have been a yes, and registering
     * again changes nothing if it wasn't. Returns the failure, or null when
     * the password changed. Cancellation is passed on as is.
     */
    suspend fun changeThenRegisterPush(change: suspend () -> Unit, registerPush: () -> Unit): Throwable? {
        val failure = try {
            change()
            null
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            e
        }
        val refused = failure is ApiException && failure.status in 400..499
        if (!refused) registerPush()
        return failure
    }
}
