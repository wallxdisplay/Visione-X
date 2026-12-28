package com.wallx.play.core

/**
 * How the player's own screens (pairing, starting, waiting) fit the display, from TVs down to
 * small LED panels. LED controllers (Huidu, Novastar and similar) often report the panel's own
 * pixel size to Android, e.g. 256 × 128, so a layout made for a TV would not fit at all.
 * Sizes are in dp.
 */
object ScreenFit {
    enum class Size {
        /** TVs and monitors: the full layout (brand, steps, code and QR side by side). */
        Large,
        /** Small monitors and mid-size LED walls: scaled down, QR only when it can be scanned. */
        Medium,
        /** Small LED panels: only the pairing code (or the title), as large as it fits. */
        Tiny,
    }

    fun size(widthDp: Float, heightDp: Float): Size = when {
        widthDp >= 760f && heightDp >= 440f -> Size.Large
        widthDp >= 320f && heightDp >= 180f -> Size.Medium
        else -> Size.Tiny
    }

    /** Advance of one monospace character, in em (glyph ≈ 0.6 em plus letter spacing). */
    private const val MONO_ADVANCE_EM = 0.6f

    /**
     * Largest font size (dp) at which `chars` monospace characters with `letterSpacingEm` fit in
     * `widthDp` × `heightDp` (one line; line height ≈ 1.25 em).
     */
    fun monoFontDp(chars: Int, widthDp: Float, heightDp: Float, letterSpacingEm: Float = 0.08f): Float {
        val byWidth = widthDp / (chars.coerceAtLeast(1) * (MONO_ADVANCE_EM + letterSpacingEm))
        return minOf(byWidth, heightDp / 1.25f).coerceAtLeast(6f)
    }

    /**
     * Font size (dp) for `text` in proportional type on at most `maxLines` lines in the box: an
     * estimate (average glyph ≈ 0.55 em) that errs on the small side, capped at `maxDp`.
     */
    fun textFontDp(text: String, widthDp: Float, heightDp: Float, maxLines: Int = 2, maxDp: Float = 48f): Float {
        val chars = text.length.coerceAtLeast(1)
        var best = 6f
        for (lines in 1..maxLines.coerceAtLeast(1)) {
            val perLine = (chars + lines - 1) / lines + 1 // words do not break evenly: one char spare
            val size = minOf(widthDp / (perLine * 0.55f), heightDp / (lines * 1.3f))
            if (size > best) best = size
        }
        return best.coerceAtMost(maxDp)
    }

    /** QR side (dp) in the medium layout, or null when it would be too small to scan reliably. */
    fun qrSideDp(widthDp: Float, heightDp: Float): Float? {
        val side = minOf(heightDp, widthDp * 0.4f)
        return if (side >= 120f) side else null
    }
}
