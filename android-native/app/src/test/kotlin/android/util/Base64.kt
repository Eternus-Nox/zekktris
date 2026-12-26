package android.util

/** Android's own does nothing in tests on the computer. */
object Base64 {
    const val DEFAULT = 0
    const val NO_WRAP = 2

    @JvmStatic
    fun encodeToString(input: ByteArray, flags: Int): String {
        check(flags == NO_WRAP)
        return java.util.Base64.getEncoder().encodeToString(input)
    }

    @JvmStatic
    fun decode(str: String, @Suppress("UNUSED_PARAMETER") flags: Int): ByteArray = java.util.Base64.getMimeDecoder().decode(str)
}
