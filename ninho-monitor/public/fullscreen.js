function supportsWebkitFullscreen(video) {
  return video.webkitSupportsFullscreen === true
    && typeof video.webkitEnterFullscreen === 'function';
}

export function supportsFullscreen(video, container, documentObject) {
  return (documentObject.fullscreenEnabled === true
      && typeof container.requestFullscreen === 'function')
    || supportsWebkitFullscreen(video);
}

export function isFullscreen(video, container, documentObject) {
  return documentObject.fullscreenElement === container || video.webkitDisplayingFullscreen === true;
}

export async function toggleFullscreen(video, container, documentObject) {
  if (documentObject.fullscreenElement === container) {
    await documentObject.exitFullscreen();
    return false;
  }
  if (video.webkitDisplayingFullscreen === true && typeof video.webkitExitFullscreen === 'function') {
    video.webkitExitFullscreen();
    return false;
  }
  if (documentObject.fullscreenEnabled === true && typeof container.requestFullscreen === 'function') {
    await container.requestFullscreen();
    return true;
  }
  if (supportsWebkitFullscreen(video)) {
    video.webkitEnterFullscreen();
    return true;
  }
  throw new Error('Este navegador não oferece tela cheia para este vídeo.');
}
