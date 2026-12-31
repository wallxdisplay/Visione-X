package com.wallx.play.ui

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.FilterQuality
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.PointerEventType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import com.wallx.play.R
import com.wallx.play.core.PlayerEngine
import com.wallx.play.core.Schedule
import com.wallx.play.core.ScreenFit
import com.wallx.play.core.TouchState
import com.wallx.play.core.UiState
import com.wallx.play.data.Manifest
import com.wallx.play.data.BrandInfo
import com.wallx.play.data.Playing
import com.wallx.play.data.Playlist
import kotlinx.coroutines.delay
import java.text.DateFormat
import java.util.Date

private val Indigo = Color(0xFF4F46E5)
private val Orange = Color(0xFFD77836)
private val Ink = Color(0xFF0B1020)

/** White label: the brand for the player's own screens (null = WallX Play). */
val LocalBrand = staticCompositionLocalOf<BrandInfo?> { null }

/** The name the player's own texts use: the brand's, else WallX Play. */
@Composable
private fun productName(): String = LocalBrand.current?.name ?: stringResource(R.string.app_name)

@Composable
fun PlayerRoot(engine: PlayerEngine) {
    val ui by engine.ui.collectAsState()
    val status by engine.status.collectAsState()
    val brand by engine.brand.collectAsState()
    CompositionLocalProvider(LocalBrand provides brand) { PlayerScreens(engine, ui, status) }
}

@Composable
private fun PlayerScreens(engine: PlayerEngine, ui: UiState, status: com.wallx.play.core.Status) {
    Box(Modifier.fillMaxSize().background(Color.Black)) {
        when (val s = ui) {
            UiState.Starting -> Message(stringResource(R.string.starting), null)
            is UiState.Pairing -> PairingScreen(s)
            is UiState.Waiting -> Message(
                stringResource(R.string.waiting_title),
                stringResource(R.string.waiting_body, s.orgName, s.screenName),
            )
            is UiState.NoContent -> Message(
                stringResource(R.string.no_content_title),
                stringResource(R.string.no_content_body, s.orgName, s.screenName, productName()),
            )
            is UiState.Playing -> Playback(s, engine)
        }
        // Small, unobtrusive status line (bottom-left) only when something needs attention.
        val note = when {
            status.syncProgress != null -> stringResource(R.string.syncing, status.syncProgress ?: 0)
            !status.online && ui is UiState.Playing -> stringResource(R.string.offline_note)
            !status.online -> stringResource(R.string.cannot_connect, productName())
            else -> null
        }
        if (note != null) {
            Text(
                note,
                color = Color.White.copy(alpha = 0.75f),
                fontSize = 12.sp,
                modifier = Modifier.align(Alignment.BottomStart).padding(10.dp)
                    .background(Color.Black.copy(alpha = 0.5f), RoundedCornerShape(6.dp)).padding(horizontal = 8.dp, vertical = 4.dp),
            )
        }
    }
}

/** Resolves the schedule every 15 s and plays the winning playlist. */
@Composable
private fun Playback(state: UiState.Playing, engine: PlayerEngine) {
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(Unit) {
        while (true) {
            delay(15_000)
            now = System.currentTimeMillis()
        }
    }
    val m = state.manifest
    val resolution = Schedule.resolvePlaylist(m.schedules, m.defaultPlaylistId, m.emergency, now)
    val ctx = remember(m, state.library) { RenderContext(m, state.library, engine.live, engine::serverNow, engine.data) }
    val playlist = resolution.playlistId?.let { ctx.playlists[it] }

    // Touch screen: a touch starts a visit on the home page; taps open pages; idle ends it.
    // An emergency override takes the screen as usual.
    val touch = m.touch?.takeIf { resolution.source != "emergency" }
    var touchState by remember(m.touch) { mutableStateOf(TouchState()) }
    val page = touch?.let { touchState.page(it) }?.let { ctx.layouts[it] }
    val endsAt = touch?.let { touchState.endsAt(it) }
    LaunchedEffect(endsAt) {
        if (endsAt != null) {
            delay((endsAt - System.currentTimeMillis()).coerceAtLeast(0))
            touchState = touchState.ended()
        }
    }
    if (touch != null) {
        val nav = remember(touch) {
            TouchNav { action, pageId ->
                engine.plays.end(engine.plays.start("tap", pageId))
                touchState = touchState.act(touch, action, System.currentTimeMillis())
            }
        }
        Box(
            Modifier.fillMaxSize().pointerInput(touch) {
                // Observe every touch (without consuming it): keeps the visit going or starts one.
                awaitPointerEventScope {
                    while (true) {
                        val e = awaitPointerEvent(PointerEventPass.Initial)
                        if (e.type == PointerEventType.Press) touchState = touchState.touched(touch, System.currentTimeMillis())
                    }
                }
            },
        ) {
            if (page != null) {
                engine.nowPlaying = Playing(null, page.id, "touch")
                Rotated(m.rotation) {
                    CompositionLocalProvider(LocalPlayLog provides engine.plays, LocalTouchNav provides nav) { LayoutView(page, ctx) }
                }
            } else {
                // Attract loop: the schedule plays until someone touches the screen.
                SchedulePlayback(playlist, resolution.source, m, ctx, engine)
            }
        }
        return
    }
    SchedulePlayback(playlist, resolution.source, m, ctx, engine)
}

@Composable
private fun SchedulePlayback(playlist: Playlist?, source: String, m: Manifest, ctx: RenderContext, engine: PlayerEngine) {
    if (playlist == null) {
        engine.nowPlaying = Playing(null, null, source)
        Box(Modifier.fillMaxSize().background(Color.Black))
        return
    }
    // Sync group: every playlist follows the group's timeline on the measured server clock.
    val syncClock = remember(m.sync?.anchor) { m.sync?.let { SyncClock(it.anchor, engine::serverNow) } }
    Rotated(m.rotation) {
        CompositionLocalProvider(LocalPlayLog provides engine.plays, LocalSyncClock provides syncClock) {
            val player: @Composable () -> Unit = {
                PlaylistPlayer(playlist.items, ctx) { item ->
                    engine.nowPlaying = Playing(playlist.id, item?.id, source)
                }
            }
            val tile = m.sync?.tile
            if (tile != null) WallTileView(tile) { player() } else player()
        }
    }
}

/** Decodes a data:image/...;base64 logo (null when absent or unreadable). */
internal fun decodeLogo(dataUrl: String?): android.graphics.Bitmap? {
    if (dataUrl == null) return null
    val comma = dataUrl.indexOf(',')
    if (!dataUrl.startsWith("data:image/") || comma < 0) return null
    return runCatching {
        val bytes = android.util.Base64.decode(dataUrl.substring(comma + 1), android.util.Base64.DEFAULT)
        android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
    }.getOrNull()
}

@Composable
private fun Brand(compact: Boolean = false) {
    val brand = LocalBrand.current
    val k = if (compact) 0.55f else 1f
    if (brand != null) {
        val logo = remember(brand.logo) { decodeLogo(brand.logo) }
        Row(verticalAlignment = Alignment.CenterVertically) {
            if (logo != null) {
                Image(logo.asImageBitmap(), null, Modifier.height((56 * k).dp))
                Spacer(Modifier.size((16 * k).dp))
            }
            Text(brand.name, color = Color.White, fontSize = (28 * k).sp, fontWeight = FontWeight.Bold)
        }
        return
    }
    Row(verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size((44 * k).dp).clip(RoundedCornerShape((10 * k).dp)).background(Indigo), contentAlignment = Alignment.Center) {
            Text("X", color = Orange, fontSize = (26 * k).sp, fontWeight = FontWeight.ExtraBold)
        }
        Spacer(Modifier.size((14 * k).dp))
        Text("WallX Play", color = Color.White, fontSize = (28 * k).sp, fontWeight = FontWeight.Bold)
    }
}

/** A size worked out in dp as a font size (fonts follow the display's font scale otherwise). */
@Composable
private fun dpFont(dp: Float): TextUnit = with(LocalDensity.current) { dp.dp.toSp() }

@Composable
private fun Message(title: String, body: String?) {
    BoxWithConstraints(Modifier.fillMaxSize().background(Ink)) {
        val w = maxWidth.value
        val h = maxHeight.value
        when (ScreenFit.size(w, h)) {
            ScreenFit.Size.Large -> Column(
                Modifier.fillMaxSize().padding(48.dp),
                verticalArrangement = Arrangement.Center,
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Brand()
                Spacer(Modifier.height(32.dp))
                Text(title, color = Color.White, fontSize = 30.sp, fontWeight = FontWeight.SemiBold, textAlign = TextAlign.Center)
                if (body != null) {
                    Spacer(Modifier.height(12.dp))
                    Text(body, color = Color(0xFFCBD5E1), fontSize = 18.sp, textAlign = TextAlign.Center)
                }
            }
            ScreenFit.Size.Medium -> Column(
                Modifier.fillMaxSize().padding(16.dp),
                verticalArrangement = Arrangement.Center,
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                if (h >= 240f) {
                    Brand(compact = true)
                    Spacer(Modifier.height(12.dp))
                }
                Text(title, color = Color.White, fontSize = dpFont(ScreenFit.textFontDp(title, w - 32f, (h - 32f) * 0.35f, 2, 26f)), fontWeight = FontWeight.SemiBold, textAlign = TextAlign.Center)
                if (body != null && h >= 220f) {
                    Spacer(Modifier.height(6.dp))
                    Text(body, color = Color(0xFFCBD5E1), fontSize = dpFont(ScreenFit.textFontDp(body, w - 32f, (h - 32f) * 0.4f, 3, 16f)), textAlign = TextAlign.Center)
                }
            }
            // Small LED panel: the title alone, as large as it fits.
            ScreenFit.Size.Tiny -> Box(Modifier.fillMaxSize().padding(4.dp), contentAlignment = Alignment.Center) {
                Text(
                    title,
                    color = Color.White,
                    fontSize = dpFont(ScreenFit.textFontDp(title, w - 8f, h - 8f, 2, 40f)),
                    fontWeight = FontWeight.SemiBold,
                    textAlign = TextAlign.Center,
                    maxLines = 2,
                )
            }
        }
    }
}

@Composable
private fun PairingScreen(s: UiState.Pairing) {
    val qr = remember(s.url) { s.url?.let { qrBitmap(it) } }
    BoxWithConstraints(Modifier.fillMaxSize().background(Ink)) {
        val w = maxWidth.value
        val h = maxHeight.value
        when (ScreenFit.size(w, h)) {
            ScreenFit.Size.Large -> PairingFull(s, qr)
            ScreenFit.Size.Medium -> PairingMedium(s, qr, w, h)
            ScreenFit.Size.Tiny -> PairingTiny(s, w, h)
        }
    }
}

/** TVs and monitors: brand, steps and code beside the QR code. */
@Composable
private fun PairingFull(s: UiState.Pairing, qr: android.graphics.Bitmap?) {
    Row(
        Modifier.fillMaxSize().padding(56.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceEvenly,
    ) {
        Column(Modifier.weight(1f)) {
            Brand()
            Spacer(Modifier.height(36.dp))
            Text(stringResource(R.string.pair_title), color = Color.White, fontSize = 34.sp, fontWeight = FontWeight.SemiBold)
            Spacer(Modifier.height(16.dp))
            Text("1. " + stringResource(R.string.pair_step1, productName()), color = Color(0xFFCBD5E1), fontSize = 18.sp)
            Text("2. " + stringResource(R.string.pair_step2), color = Color(0xFFCBD5E1), fontSize = 18.sp)
            Spacer(Modifier.height(28.dp))
            Text(
                s.code.chunked(3).joinToString(" "),
                color = Color.White,
                fontSize = 72.sp,
                fontWeight = FontWeight.Bold,
                fontFamily = FontFamily.Monospace,
                letterSpacing = 6.sp,
            )
            s.expiresAt?.let {
                Spacer(Modifier.height(8.dp))
                Text(
                    stringResource(R.string.pair_expires, DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT).format(Date(it))),
                    color = Color(0xFF94A3B8),
                    fontSize = 14.sp,
                )
            }
        }
        if (qr != null) {
            Box(Modifier.size(280.dp).clip(RoundedCornerShape(12.dp)).background(Color.White).padding(14.dp)) {
                Image(qr.asImageBitmap(), null, Modifier.fillMaxSize(), filterQuality = FilterQuality.None)
            }
        }
    }
}

/** Small monitors and mid-size LED walls: everything scaled to fit, QR only when scannable. */
@Composable
private fun PairingMedium(s: UiState.Pairing, qr: android.graphics.Bitmap?, w: Float, h: Float) {
    val pad = (minOf(w, h) * 0.05f).coerceIn(8f, 24f)
    val innerW = w - 2 * pad
    val innerH = h - 2 * pad
    val qrSide = if (qr != null) ScreenFit.qrSideDp(innerW, innerH) else null
    val colW = innerW - (qrSide?.let { it + pad } ?: 0f)
    val code = s.code.chunked(3).joinToString(" ")
    val title = stringResource(R.string.pair_title)
    val showBrand = innerH >= 220f
    val showSteps = innerH >= 300f
    Row(Modifier.fillMaxSize().padding(pad.dp), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.Center) {
            if (showBrand) {
                Brand(compact = true)
                Spacer(Modifier.height(10.dp))
            }
            Text(title, color = Color.White, fontSize = dpFont(ScreenFit.textFontDp(title, colW, innerH * 0.2f, 2, 26f)), fontWeight = FontWeight.SemiBold)
            if (showSteps) {
                Spacer(Modifier.height(8.dp))
                Text("1. " + stringResource(R.string.pair_step1, productName()), color = Color(0xFFCBD5E1), fontSize = 14.sp)
                Text("2. " + stringResource(R.string.pair_step2), color = Color(0xFFCBD5E1), fontSize = 14.sp)
            }
            Spacer(Modifier.height(8.dp))
            Text(
                code,
                color = Color.White,
                fontSize = dpFont(ScreenFit.monoFontDp(code.length, colW, innerH * 0.45f).coerceAtMost(72f)),
                fontWeight = FontWeight.Bold,
                fontFamily = FontFamily.Monospace,
                letterSpacing = 0.08.em,
                maxLines = 1,
                softWrap = false,
            )
        }
        if (qr != null && qrSide != null) {
            Spacer(Modifier.width(pad.dp))
            Box(Modifier.size(qrSide.dp).clip(RoundedCornerShape((qrSide * 0.04f).dp)).background(Color.White).padding((qrSide * 0.05f).dp)) {
                Image(qr.asImageBitmap(), null, Modifier.fillMaxSize(), filterQuality = FilterQuality.None)
            }
        }
    }
}

/** Small LED panels: only the pairing code, as large as it fits (typed in the web app). */
@Composable
private fun PairingTiny(s: UiState.Pairing, w: Float, h: Float) {
    val code = s.code.chunked(3).joinToString(" ")
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
        Text(
            code,
            color = Color.White,
            fontSize = dpFont(ScreenFit.monoFontDp(code.length, w * 0.94f, h * 0.9f)),
            fontWeight = FontWeight.Bold,
            fontFamily = FontFamily.Monospace,
            letterSpacing = 0.08.em,
            maxLines = 1,
            softWrap = false,
            textAlign = TextAlign.Center,
        )
    }
}
