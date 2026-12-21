import type { Config } from 'tailwindcss'
import typography from '@tailwindcss/typography'

const config: Config = {
  content: [
    './src/pages/**/*.{js,ts,jsx,tsx,mdx}',
    './src/components/**/*.{js,ts,jsx,tsx,mdx}',
    './src/app/**/*.{js,ts,jsx,tsx,mdx}',
    // Helpers return class names as strings (score-buckets getScoreBgColor,
    // audience grades, commercial and gold-list badges). Unscanned, 18 of
    // them were never generated and rendered colourless (BRO-5519 review).
    './src/config/**/*.{js,ts,jsx,tsx}',
    './src/lib/**/*.{js,ts,jsx,tsx}',
  ],
  theme: {
    fontFamily: {
      // Literal family names only — no var(). A var() whose custom property is
      // undefined makes the ENTIRE font-family declaration invalid at
      // computed-value time, so the browser uses the initial value (Times New
      // Roman) rather than continuing down this stack. That is exactly how the
      // 2026-08-16 serif incident reached production. See the @font-face block
      // at the top of src/app/globals.css.
      sans: [
        'InterVariable',
        'InterVariable Fallback',
        'Inter',
        'ui-sans-serif',
        '-apple-system',
        'BlinkMacSystemFont',
        'Segoe UI',
        'Roboto',
        'Helvetica Neue',
        'Arial',
        'sans-serif',
      ],
    },
    extend: {
      colors: {
        // Score colors - tiered system
        score: {
          // Must See (85-100) - Bright Gold
          'must-see': '#FFD700',
          'must-see-bg': 'rgba(255, 215, 0, 0.15)',
          // Great (75-84) - Green
          great: '#22c55e',
          'great-bg': 'rgba(34, 197, 94, 0.15)',
          // Good (65-74) - Teal
          good: '#14b8a6',
          'good-bg': 'rgba(20, 184, 166, 0.15)',
          // Tepid (55-64) - Amber
          tepid: '#d97706',
          'tepid-bg': 'rgba(217, 119, 6, 0.15)',
          // Skip (0-54) - Red
          skip: '#ef4444',
          'skip-bg': 'rgba(239, 68, 68, 0.15)',
          // Legacy aliases for compatibility
          high: '#22c55e',
          'high-bg': 'rgba(34, 197, 94, 0.15)',
          medium: '#d97706',
          'medium-bg': 'rgba(217, 119, 6, 0.15)',
          low: '#ef4444',
          'low-bg': 'rgba(239, 68, 68, 0.15)',
          none: '#6b7280',
        },
        // Supporting text matches review-quote brightness (text-gray-300 = #d1d5db). Tailwind's
        // default gray-400 (#9ca3af, 6.8:1) read much dimmer than the quotes, so it is lifted to
        // gray-300's value: 11.7:1 on surface.raised. BRO-6675 (app parity: BRO-6673)
        gray: { 400: '#d1d5db' },
        // Muted text (dates, critics, labels): 9.2:1 on surface.raised, 6.8:1 on elevated.
        // Use instead of text-gray-500/600, which are 3.6:1 / 2.3:1. BRO-6511, brightened BRO-6675
        'fg-muted': '#b8bec9',
        // Input placeholders only: deliberately dimmer than text so a hint never reads as a value (4.6:1 on elevated)
        'fg-placeholder': '#969da9',
        // Surface colors - deeper, richer darks
        surface: {
          DEFAULT: '#0f0f14',
          raised: '#1a1a24',
          overlay: '#2a2a38',
          elevated: '#32323f',
        },
        // Toast light bar (owner's pick 2026-12-21, BRO-9700; same as the app's Toast).
        // Ink 15.6:1 and action 5.0:1 on the bar.
        toast: {
          DEFAULT: '#ECEDEE',
          ink: '#0f0f14',
          action: '#8a5a1f',
          error: '#b91c1c',
        },
        // Brand - Muted gold for prestigious feel
        // Fill for gold buttons and selected toggles, always with white text (BRO-7426).
        cta: {
          DEFAULT: '#c99a6b',
          hover: '#b8895c',
        },
        brand: {
          DEFAULT: '#d4a574',
          hover: '#c4956a',
          light: '#e4b584',
          muted: 'rgba(212, 165, 116, 0.2)',
        },
        // Accent colors for variety
        accent: {
          gold: '#d4a574',
          cream: '#f5e6d3',
          purple: '#a855f7',
          warm: '#b8956a',
        },
        // Status colors
        status: {
          open: '#10b981',
          'open-bg': 'rgba(16, 185, 129, 0.2)',
          closed: '#6b7280',
          'closed-bg': 'rgba(107, 114, 128, 0.2)',
          previews: '#a855f7',
          'previews-bg': 'rgba(168, 85, 247, 0.2)',
        },
      },
      spacing: {
        'card': '1rem',
        'card-lg': '1.5rem',
        'section': '2rem',
      },
      borderRadius: {
        'card': '1rem',
        'badge': '0.625rem',
        'pill': '9999px',
      },
      fontSize: {
        'score-sm': ['0.875rem', { lineHeight: '1', fontWeight: '700' }],
        'score-md': ['1.125rem', { lineHeight: '1', fontWeight: '700' }],
        'score-lg': ['1.5rem', { lineHeight: '1', fontWeight: '700' }],
        'score-xl': ['2rem', { lineHeight: '1', fontWeight: '700' }],
      },
      boxShadow: {
        'card': '0 2px 8px -2px rgba(0, 0, 0, 0.5), 0 1px 2px -1px rgba(0, 0, 0, 0.4)',
        'card-hover': '0 8px 24px -4px rgba(0, 0, 0, 0.6), 0 4px 8px -2px rgba(0, 0, 0, 0.5)',
        'glow': '0 0 20px rgba(212, 165, 116, 0.3)',
        'glow-sm': '0 0 10px rgba(212, 165, 116, 0.2)',
      },
      backgroundImage: {
        'gradient-radial': 'radial-gradient(var(--tw-gradient-stops))',
        'gradient-brand': 'linear-gradient(135deg, #d4a574 0%, #b8956a 100%)',
        // Button gold (BRO-7426): the brand champagne. Owner tried a deeper gold
        // for contrast and rejected it (2026-11-13); white text carries a shadow instead.
        'gradient-cta': 'linear-gradient(135deg, #d4a574 0%, #b8956a 100%)',
        'gradient-dark': 'linear-gradient(180deg, #1a1a24 0%, #0f0f14 100%)',
      },
      animation: {
        'fade-in': 'fadeIn 0.3s ease-out',
        'fade-up': 'fadeUp 0.7s ease-out both',
        'slide-up': 'slideUp 0.3s ease-out',
        'slide-in': 'slideIn 0.4s ease-out both',
        'scale-in': 'scaleIn 0.3s cubic-bezier(0.34,1.56,0.64,1) both',
        'pulse-subtle': 'pulseSubtle 2s ease-in-out infinite',
      },
      keyframes: {
        fadeIn: {
          '0%': { opacity: '0' },
          '100%': { opacity: '1' },
        },
        fadeUp: {
          '0%': { opacity: '0', transform: 'translateY(16px)' },
          '100%': { opacity: '1', transform: 'translateY(0)' },
        },
        slideUp: {
          '0%': { opacity: '0', transform: 'translateY(10px)' },
          '100%': { opacity: '1', transform: 'translateY(0)' },
        },
        slideIn: {
          '0%': { opacity: '0', transform: 'translateX(-10px)' },
          '100%': { opacity: '1', transform: 'translateX(0)' },
        },
        scaleIn: {
          '0%': { opacity: '0', transform: 'scale(0.5)' },
          '100%': { opacity: '1', transform: 'scale(1)' },
        },
        pulseSubtle: {
          '0%, 100%': { opacity: '1' },
          '50%': { opacity: '0.8' },
        },
      },
    },
  },
  plugins: [typography],
}
export default config
