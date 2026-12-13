import { Skia } from '@shopify/react-native-skia';
import { useMemo } from 'react';
import { Image, PixelRatio, View } from 'react-native';
import { reportError } from '../lib/sentry';

/** 24×24 vector glyphs drawn with Skia (no icon font or extra dependency needed). */
const GLYPHS = {
  video: 'M18 4l2 4h-3l-2-4h-2l2 4h-3l-2-4H8l2 4H7L5 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V4h-4z',
  audio: 'M12 3v10.55c-.59-.34-1.27-.55-2-.55-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4V7h4V3h-6z',
  text: 'M5 4v3h5.5v12h3V7H19V4z',
  mic: 'M12 14c1.66 0 2.99-1.34 2.99-3L15 5c0-1.66-1.34-3-3-3S9 3.34 9 5v6c0 1.66 1.34 3 3 3zm5.3-3c0 3-2.54 5.1-5.3 5.1S6.7 14 6.7 11H5c0 3.41 2.72 6.23 6 6.72V21h2v-3.28c3.28-.48 6-3.3 6-6.72h-1.7z',
  stop: 'M6 6h12v12H6z',
  plus: 'M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z',
  split: 'M9.64 7.64c.23-.5.36-1.05.36-1.64 0-2.21-1.79-4-4-4S2 3.79 2 6s1.79 4 4 4c.59 0 1.14-.13 1.64-.36L10 12l-2.36 2.36C7.14 14.13 6.59 14 6 14c-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4c0-.59-.13-1.14-.36-1.64L12 14l7 7h3v-1L9.64 7.64zM6 8c-1.1 0-2-.89-2-2s.9-2 2-2 2 .89 2 2-.9 2-2 2zm0 12c-1.1 0-2-.89-2-2s.9-2 2-2 2 .89 2 2-.9 2-2 2zm6-7.5c-.28 0-.5-.22-.5-.5s.22-.5.5-.5.5.22.5.5-.22.5-.5.5zM19 3l-6 6 2 2 7-7V3z',
  crop: 'M7 3v4H3v2h4v10h10v4h2v-4h4v-2h-4V7H9V3H7zm2 6h6v6H9V9z',
  duplicate: 'M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z',
  delete: 'M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z',
  play: 'M8 5v14l11-7z',
  pause: 'M6 19h4V5H6v14zm8-14v14h4V5h-4z',
} as const;

export type IconName = keyof typeof GLYPHS;

// Rendered glyphs as PNG data URIs, keyed by name, pixel size and color. Icons are static, so each
// variant is drawn once on a CPU raster surface. A Skia <Canvas> per icon would give every icon its
// own TextureView and GL surface: the editor had ~20 of them, and recreating them all on the main
// thread when returning to the editor froze the UI for seconds on slower GPUs.
const rendered = new Map<string, string | null>();

function glyphUri(name: IconName, px: number, color: string): string | null {
  const key = `${name}|${px}|${color}`;
  const hit = rendered.get(key);
  if (hit !== undefined) return hit;
  let uri: string | null = null;
  try {
    const surface = Skia.Surface.Make(px, px);
    const path = Skia.Path.MakeFromSVGString(GLYPHS[name]);
    if (surface && path) {
      const paint = Skia.Paint();
      paint.setAntiAlias(true);
      paint.setColor(Skia.Color(color));
      const canvas = surface.getCanvas();
      canvas.scale(px / 24, px / 24);
      canvas.drawPath(path, paint);
      surface.flush();
      const image = surface.makeImageSnapshot();
      uri = `data:image/png;base64,${image.encodeToBase64()}`;
      image.dispose();
    }
    path?.dispose();
    surface?.dispose();
  } catch (e) {
    reportError(e, { op: 'icon.render', icon: name });
  }
  rendered.set(key, uri);
  return uri;
}

export function Icon(props: { name: IconName; size?: number; color: string }) {
  const size = props.size ?? 20;
  const px = Math.max(1, Math.round(PixelRatio.getPixelSizeForLayoutSize(size)));
  const uri = useMemo(() => glyphUri(props.name, px, props.color), [props.name, px, props.color]);
  return (
    <View style={{ width: size, height: size }} pointerEvents="none">
      {uri ? <Image source={{ uri }} style={{ width: size, height: size }} fadeDuration={0} accessible={false} /> : null}
    </View>
  );
}
