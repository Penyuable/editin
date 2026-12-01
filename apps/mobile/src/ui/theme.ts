/** Dark UI so video colors are judged against a neutral background (PRD 8.3). */
export const colors = {
  bg: '#0E0F12',
  surface: '#17191E',
  surface2: '#22252C',
  border: '#2E323B',
  text: '#F2F3F5',
  textDim: '#9AA0AB',
  accent: '#F5A524',
  accentText: '#1A1204',
  danger: '#F2545B',
  success: '#3CC98B',
  trackVideo: '#3B6FD8',
  trackAudio: '#2EA37A',
  trackText: '#A05BD8',
  playhead: '#FFFFFF',
} as const;

export const space = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24 } as const;

/** Minimum touch target (PRD accessibility: >= 44 pt). */
export const TOUCH = 44;

export const font = { sm: 12, md: 14, lg: 17, xl: 22 } as const;
