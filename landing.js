// Landing page: start the background clip only where it is welcome (motion allowed, a screen wide enough to be worth the download).
const clip = document.getElementById('heroClip'), toggle = document.getElementById('clipToggle');
const calm = matchMedia('(prefers-reduced-motion: reduce)').matches, small = matchMedia('(max-width: 40rem)').matches;
if (clip && toggle && !calm && !small) {
  clip.src = 'img/hero.mp4';
  const label = () => { toggle.textContent = clip.paused ? 'Play video' : 'Pause video'; };
  clip.addEventListener('play', label); clip.addEventListener('pause', label);
  toggle.addEventListener('click', () => (clip.paused ? clip.play() : clip.pause()));
  clip.play().then(() => { toggle.hidden = false; }).catch(() => { /* autoplay refused: the poster stays */ });
}
