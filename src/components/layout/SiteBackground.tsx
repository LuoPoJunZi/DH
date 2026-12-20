import { useEffect, useRef, useState } from 'react';
import { imageConfig } from '../../config/site/images';

export function SiteBackground() {
  const [loaded, setLoaded] = useState(false);
  const imgRef = useRef<HTMLImageElement>(null);

  useEffect(() => {
    const img = imgRef.current;
    if (img && img.complete && img.naturalWidth > 0) {
      setLoaded(true);
    }
  }, []);

  if (!imageConfig.backgroundDesktop) {
    return <div className="site-background" aria-hidden="true" />;
  }

  return (
    <div className="site-background" aria-hidden="true">
      <picture>
        {imageConfig.backgroundMobile && (
          <source media="(max-width: 760px)" srcSet={imageConfig.backgroundMobile} />
        )}
        <img
          ref={imgRef}
          className="site-background__image"
          data-loaded={loaded}
          src={imageConfig.backgroundDesktop}
          alt=""
          width={1920}
          height={1080}
          decoding="async"
          referrerPolicy="no-referrer"
          onLoad={() => setLoaded(true)}
          onError={() => setLoaded(false)}
        />
      </picture>
    </div>
  );
}
