import type { BoardThemeId, PieceThemeId, PlayStrengthPreset } from '../types/chess.ts';

export interface UserPreferences {
  boardTheme: BoardThemeId;
  pieceTheme: PieceThemeId;
  showCoordinates: boolean;
  playStrength: PlayStrengthPreset;
}

export interface PlayStrengthConfig {
  id: PlayStrengthPreset;
  label: string;
  shortLabel: string;
  skillLevel: number;
  limitStrength: boolean;
  elo?: number;
  movetimeMs: number;
  specText: string;
}

export const BOARD_THEMES: Array<{
  id: BoardThemeId;
  label: string;
  lightHex: string;
  darkHex: string;
}> = [
  { id: 'ivory_walnut', label: 'Ivory & Walnut', lightHex: '#F4EFE2', darkHex: '#8C5A3C' },
  { id: 'classic_wood', label: 'Tournament Wood', lightHex: '#F0D9B5', darkHex: '#B58863' },
  { id: 'emerald_linen', label: 'Emerald Linen', lightHex: '#EEEED2', darkHex: '#769656' },
  { id: 'ocean_slate', label: 'Ocean Slate', lightHex: '#E4EAF0', darkHex: '#5D7A97' },
];

export const PIECE_THEMES: Array<{ id: PieceThemeId; label: string }> = [
  { id: 'chessnut', label: 'Chessnut Pro' },
  { id: 'cburnett', label: 'Classic Lichess' },
];

export const PLAY_STRENGTH_PRESETS: Record<PlayStrengthPreset, PlayStrengthConfig> = {
  max: {
    id: 'max',
    label: 'Full Strength (Skill 20)',
    shortLabel: 'Max SF19',
    skillLevel: 20,
    limitStrength: false,
    movetimeMs: 1200,
    specText: 'Skill Level 20 · LimitStrength Off · 1200ms',
  },
  club_1800: {
    id: 'club_1800',
    label: 'Club Master (~1800 Elo)',
    shortLabel: '1800 Elo',
    skillLevel: 14,
    limitStrength: true,
    elo: 1800,
    movetimeMs: 900,
    specText: 'UCI_Elo 1800 · Skill 14 · 900ms',
  },
  casual_1400: {
    id: 'casual_1400',
    label: 'Intermediate (~1450 Elo)',
    shortLabel: '1450 Elo',
    skillLevel: 8,
    limitStrength: true,
    elo: 1450,
    movetimeMs: 700,
    specText: 'UCI_Elo 1450 · Skill 8 · 700ms',
  },
  beginner_1000: {
    id: 'beginner_1000',
    label: 'Casual (~1100 Elo)',
    shortLabel: '1100 Elo',
    skillLevel: 3,
    limitStrength: true,
    elo: 1100,
    movetimeMs: 500,
    specText: 'UCI_Elo 1100 · Skill 3 · 500ms',
  },
};

const STORAGE_KEY = 'ashlok_chess_prefs_v1';

const DEFAULT_PREFS: UserPreferences = {
  boardTheme: 'ivory_walnut',
  pieceTheme: 'chessnut',
  showCoordinates: true,
  playStrength: 'max',
};

type PrefsListener = (prefs: UserPreferences) => void;

class PreferencesStore {
  private prefs: UserPreferences;
  private listeners = new Set<PrefsListener>();

  constructor() {
    this.prefs = this.load();
  }

  private load(): UserPreferences {
    try {
      if (typeof localStorage === 'undefined') return { ...DEFAULT_PREFS };
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return { ...DEFAULT_PREFS };
      const parsed = JSON.parse(raw) as Partial<UserPreferences>;
      return {
        boardTheme:
          parsed.boardTheme && BOARD_THEMES.some((t) => t.id === parsed.boardTheme)
            ? parsed.boardTheme
            : DEFAULT_PREFS.boardTheme,
        pieceTheme:
          parsed.pieceTheme && PIECE_THEMES.some((t) => t.id === parsed.pieceTheme)
            ? parsed.pieceTheme
            : DEFAULT_PREFS.pieceTheme,
        showCoordinates:
          typeof parsed.showCoordinates === 'boolean'
            ? parsed.showCoordinates
            : DEFAULT_PREFS.showCoordinates,
        playStrength:
          parsed.playStrength && parsed.playStrength in PLAY_STRENGTH_PRESETS
            ? parsed.playStrength
            : DEFAULT_PREFS.playStrength,
      };
    } catch {
      return { ...DEFAULT_PREFS };
    }
  }

  private persist(): void {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(this.prefs));
      }
    } catch {
      // Ignore storage quota errors cleanly
    }
  }

  get(): UserPreferences {
    return this.prefs;
  }

  update(patch: Partial<UserPreferences>): UserPreferences {
    this.prefs = { ...this.prefs, ...patch };
    this.persist();
    for (const l of this.listeners) {
      l(this.prefs);
    }
    return this.prefs;
  }

  subscribe(listener: PrefsListener): () => void {
    this.listeners.add(listener);
    listener(this.prefs);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

export const preferencesStore = new PreferencesStore();
