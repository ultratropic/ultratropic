import { useEffect, useState, type ImgHTMLAttributes, type Ref } from 'react';

/**
 * A photo that may not arrive. It's tried again by itself once, and whenever the
 * connection comes back; until then `failed` says to show words in its place.
 * Put `key` and `onError` on the <img>.
 */
export function usePhoto(src: string) {
  const [state, setState] = useState({ src, tries: 0, failed: false });
  const now = state.src === src ? state : { src, tries: 0, failed: false };
  const retry = () => setState({ src, tries: now.tries + 1, failed: false });

  const { failed, tries } = now;
  useEffect(() => {
    if (!failed) return;
    const t = tries === 0 ? window.setTimeout(retry, 1500) : undefined;
    window.addEventListener('online', retry);
    return () => { clearTimeout(t); window.removeEventListener('online', retry); };
  }, [src, failed, tries]); // eslint-disable-line react-hooks/exhaustive-deps

  return { failed, retry, key: `${src}:${tries}`, onError: () => setState({ src, tries, failed: true }) };
}

/**
 * A gallery photo. When it can't be loaded, words and a way to retry sit in its
 * place; the image itself stays, since the page measures it.
 */
export default function Photo({ src, imgRef, inButton, style, ...img }: ImgHTMLAttributes<HTMLImageElement> & {
  src: string;
  imgRef?: Ref<HTMLImageElement>;
  /** Already inside a button (a tile), so Retry can't be one of its own. */
  inButton?: boolean;
}) {
  const { failed, retry, key, onError } = usePhoto(src);
  return (
    <>
      <img {...img} key={key} ref={imgRef} src={src} onError={onError} style={failed ? { ...style, opacity: 0 } : style} />
      {failed && (inButton ? (
        <span className="photo-failed" onClick={(e) => {
          if (e.metaKey || e.ctrlKey || e.shiftKey) return; // picking several still works
          e.stopPropagation();
          retry();
        }}>Couldn't load<span className="as-link">Retry</span></span>
      ) : (
        <span className="photo-failed" role="alert">
          Couldn't load this photo
          <button className="text-btn" onPointerDown={(e) => e.stopPropagation()} onPointerUp={(e) => e.stopPropagation()}
            onClick={(e) => { e.stopPropagation(); retry(); }}>Retry</button>
        </span>
      ))}
    </>
  );
}

/** A project's cover. */
export function Cover({ thumb }: { thumb: string }) {
  const { failed, key, onError } = usePhoto(`/i/${thumb}`);
  return failed ? <span className="meta">Couldn't load</span>
    : <img key={key} src={`/i/${thumb}`} alt="" loading="lazy" onError={onError} />;
}
