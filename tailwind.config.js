/** @type {import('tailwindcss').Config} */
export default {
  darkMode: "class",
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        rail: "hsl(var(--color-bg-rail) / <alpha-value>)",
        list: "hsl(var(--color-bg-list) / <alpha-value>)",
        canvas: "hsl(var(--color-bg-canvas) / <alpha-value>)",
        elevated: "hsl(var(--color-bg-elevated) / <alpha-value>)",
        subtle: "hsl(var(--color-bg-subtle) / <alpha-value>)",
        hover: "hsl(var(--color-bg-hover) / <alpha-value>)",
        fg: {
          DEFAULT: "hsl(var(--color-fg) / <alpha-value>)",
          secondary: "hsl(var(--color-fg-secondary) / <alpha-value>)",
          muted: "hsl(var(--color-fg-muted) / <alpha-value>)",
        },
        border: {
          DEFAULT: "hsl(var(--color-border) / <alpha-value>)",
          subtle: "hsl(var(--color-border-subtle) / <alpha-value>)",
        },
        accent: {
          DEFAULT: "hsl(var(--color-accent) / <alpha-value>)",
          soft: "hsl(var(--color-accent-soft) / <alpha-value>)",
          fg: "hsl(var(--color-accent-fg) / <alpha-value>)",
        },
        card: {
          DEFAULT: "hsl(var(--color-card) / <alpha-value>)",
          soft: "hsl(var(--color-card-soft) / <alpha-value>)",
        },
        long: {
          DEFAULT: "hsl(var(--color-long) / <alpha-value>)",
          soft: "hsl(var(--color-long-soft) / <alpha-value>)",
        },
        table: {
          DEFAULT: "hsl(var(--color-table) / <alpha-value>)",
          soft: "hsl(var(--color-table-soft) / <alpha-value>)",
        },
        success: {
          DEFAULT: "hsl(var(--color-success) / <alpha-value>)",
          soft: "hsl(var(--color-success-soft) / <alpha-value>)",
        },
        warning: {
          DEFAULT: "hsl(var(--color-warning) / <alpha-value>)",
          soft: "hsl(var(--color-warning-soft) / <alpha-value>)",
        },
        danger: {
          DEFAULT: "hsl(var(--color-danger) / <alpha-value>)",
          soft: "hsl(var(--color-danger-soft) / <alpha-value>)",
        },
        highlight: "hsl(var(--color-highlight) / <alpha-value>)",
      },
      fontFamily: {
        sans: ["var(--font-sans)"],
        mono: ["var(--font-mono)"],
      },
      borderRadius: {
        sm: "var(--radius-sm)",
        md: "var(--radius-md)",
        lg: "var(--radius-lg)",
      },
      boxShadow: {
        sm: "var(--shadow-sm)",
        md: "var(--shadow-md)",
        lg: "var(--shadow-lg)",
      },
    },
  },
  plugins: [],
};
