package com.example.ui.theme

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

private val AshlokDarkColorScheme =
  darkColorScheme(
    primary = Color(0xFFD4AF37),
    onPrimary = Color(0xFF0B0E14),
    secondary = Color(0xFF38BDF8),
    onSecondary = Color(0xFF0B0E14),
    background = Color(0xFF0B0E14),
    onBackground = Color(0xFFF3F4F6),
    surface = Color(0xFF141923),
    onSurface = Color(0xFFF3F4F6),
    surfaceVariant = Color(0xFF1A2130),
    onSurfaceVariant = Color(0xFF94A3B8),
  )

@Composable
fun MyApplicationTheme(content: @Composable () -> Unit) {
  MaterialTheme(
    colorScheme = AshlokDarkColorScheme,
    typography = Typography,
    content = content,
  )
}
