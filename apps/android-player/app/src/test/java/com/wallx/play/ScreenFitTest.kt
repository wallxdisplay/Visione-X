package com.wallx.play

import com.wallx.play.core.ScreenFit
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ScreenFitTest {
    @Test
    fun picksLayoutByDisplaySize() {
        // 1080p TV box (xhdpi) and a 720p mdpi box keep the full layout.
        assertEquals(ScreenFit.Size.Large, ScreenFit.size(960f, 540f))
        assertEquals(ScreenFit.Size.Large, ScreenFit.size(1280f, 720f))
        // 720p at hdpi, a small monitor or a mid-size LED wall: scaled down.
        assertEquals(ScreenFit.Size.Medium, ScreenFit.size(640f, 360f))
        assertEquals(ScreenFit.Size.Medium, ScreenFit.size(512f, 256f))
        // Small LED panels (Huidu / Novastar report the panel's pixels): code only.
        assertEquals(ScreenFit.Size.Tiny, ScreenFit.size(256f, 128f))
        assertEquals(ScreenFit.Size.Tiny, ScreenFit.size(128f, 64f))
        assertEquals(ScreenFit.Size.Tiny, ScreenFit.size(128f, 256f)) // portrait panel
    }

    @Test
    fun pairingCodeFitsTinyPanels() {
        // "ABC DEF" = 7 characters on a 256 × 128 panel: bounded by the width.
        val f = ScreenFit.monoFontDp(7, 256f * 0.94f, 128f * 0.9f)
        assertTrue(f * 7 * 0.68f <= 256f * 0.94f + 0.01f)
        assertTrue(f * 1.25f <= 128f * 0.9f + 0.01f)
        assertTrue("readable", f > 40f)
        // A wide, short strip is bounded by the height.
        val strip = ScreenFit.monoFontDp(7, 900f, 40f)
        assertEquals(32f, strip, 0.01f)
        // Never below 6 dp.
        assertEquals(6f, ScreenFit.monoFontDp(7, 10f, 10f), 0.01f)
    }

    @Test
    fun qrOnlyWhenScannable() {
        assertEquals(200f, ScreenFit.qrSideDp(600f, 200f)!!, 0.01f)
        assertNotNull(ScreenFit.qrSideDp(480f, 300f))
        assertNull(ScreenFit.qrSideDp(280f, 100f))
    }

    @Test
    fun titleShrinksToFitAndIsCapped() {
        val big = ScreenFit.textFontDp("Starting", 2000f, 2000f, 2, 40f)
        assertEquals(40f, big, 0.01f)
        val small = ScreenFit.textFontDp("Waiting for content", 120f, 60f, 2, 40f)
        assertTrue(small < 20f && small >= 6f)
    }
}
