import type { ComponentProps, RefObject } from "react";
import { formatSeconds } from "./formatTime";
import { YouTubePlayer, type YouTubePlayerHandle } from "./YouTubePlayer";
import type { YouTubeLibrary } from "./youtubeTypes";

type PlayerEvents = ComponentProps<typeof YouTubePlayer>;

type YouTubeSectionProps = {
  idPrefix: string;
  error: string;
  notice: string;
  /** Why the YouTube settings cannot be read, or "". It lasts, unlike `error`, so it has its own place under the heading. */
  libraryError: string;
  youtubeLibrary: YouTubeLibrary;
  canManageLibrary: boolean;
  youtubeOpen: boolean;
  onToggleOpen: () => void;
  youtubeAvailable: boolean;
  pairedCount: number;
  youtubeQuery: string;
  onYouTubeQueryChange: (query: string) => void;
  matchingCount: number;
  allVideoIds: string[];
  visibleVideoIds: string[];
  activeVideoId: string | null;
  onSelectVideo?: (videoId: string | null) => void;

  // The embedded player. It stays mounted while a video is selected and the section is open.
  youtubeRef: RefObject<YouTubePlayerHandle | null>;
  youtubeRate: number;
  onPlayerReady: NonNullable<PlayerEvents["onReady"]>;
  onPlayerTime: NonNullable<PlayerEvents["onTime"]>;
  onPlayerState: NonNullable<PlayerEvents["onState"]>;
  onPlayerRate: NonNullable<PlayerEvents["onRate"]>;
  onPlayerVideo: NonNullable<PlayerEvents["onVideo"]>;
  onPlaylist: NonNullable<PlayerEvents["onPlaylist"]>;
  onPlayerError: NonNullable<PlayerEvents["onError"]>;
  youtubeLoading: boolean;
  youtubeTitlesLoading: boolean;
  displayedVideoTitle: string;
  canUnbind: boolean;
  unbindingVideo: boolean;
  onUnbind: () => Promise<void>;

  // YouTube transport and speed.
  youtubeTime: number;
  youtubeDuration: number;
  youtubePlaying: boolean;
  onSeekYouTube: (seconds: number) => void;
  onToggleYouTubePlayback: () => void;
  youtubeRates: number[];
  onYouTubeRateChange: (rate: number) => void;

  // Pairing another video, and adding a source when none is paired.
  hasUnpairedVideos: boolean;
  showPairingForm: boolean;
  onShowPairingForm: (show: boolean) => void;
  pairingQuery: string;
  onPairingQueryChange: (query: string) => void;
  unpairedVideoIds: string[];
  effectivePairingVideoId: string;
  onPairingVideoChange: (videoId: string) => void;
  savingPairing: boolean;
  onPairVideo: () => Promise<void>;
  youtubeSourceUrl: string;
  onYouTubeSourceUrlChange: (url: string) => void;
  savingSetup: boolean;
  onAddYouTubeSource: () => Promise<void>;
};

/** The YouTube accompaniment section of the control panel. Holds no state; PracticePlayer owns it all. */
export function YouTubeSection({
  idPrefix,
  error,
  notice,
  libraryError,
  youtubeLibrary,
  canManageLibrary,
  youtubeOpen,
  onToggleOpen,
  youtubeAvailable,
  pairedCount,
  youtubeQuery,
  onYouTubeQueryChange,
  matchingCount,
  allVideoIds,
  visibleVideoIds,
  activeVideoId,
  onSelectVideo,
  youtubeRef,
  youtubeRate,
  onPlayerReady,
  onPlayerTime,
  onPlayerState,
  onPlayerRate,
  onPlayerVideo,
  onPlaylist,
  onPlayerError,
  youtubeLoading,
  youtubeTitlesLoading,
  displayedVideoTitle,
  canUnbind,
  unbindingVideo,
  onUnbind,
  youtubeTime,
  youtubeDuration,
  youtubePlaying,
  onSeekYouTube,
  onToggleYouTubePlayback,
  youtubeRates,
  onYouTubeRateChange,
  hasUnpairedVideos,
  showPairingForm,
  onShowPairingForm,
  pairingQuery,
  onPairingQueryChange,
  unpairedVideoIds,
  effectivePairingVideoId,
  onPairingVideoChange,
  savingPairing,
  onPairVideo,
  youtubeSourceUrl,
  onYouTubeSourceUrlChange,
  savingSetup,
  onAddYouTubeSource,
}: YouTubeSectionProps) {
  return (
    // data-awake-ignore: a tap in here is about to start (or control) YouTube, so it must never start the No Sleep clip.
    <section className="control-card youtube-section" aria-label="YouTube 伴奏" data-awake-ignore>
      <button
        type="button"
        className="youtube-section-toggle"
        aria-expanded={youtubeOpen}
        onClick={onToggleOpen}
      >
        <span className="youtube-section-title">YouTube 伴奏</span>
        <span className={`youtube-status-pill${youtubeAvailable ? " is-paired" : ""}`}>
          {youtubeAvailable ? `已配對 ${pairedCount} 支` : libraryError ? "讀不到設定" : "尚未配對"}
        </span>
      </button>
      {libraryError && <div className="player-message error" role="alert">{libraryError}</div>}

      {youtubeOpen && (
        <div className="youtube-section-body">
          {youtubeAvailable && (
            <>
              <div className="video-picker">
                <label className="top-search" htmlFor={`${idPrefix}-youtube-search`}>
                  <span>搜尋影片</span>
                  <input
                    id={`${idPrefix}-youtube-search`}
                    name="youtubeQuery"
                    type="search"
                    value={youtubeQuery}
                    onChange={(event) => onYouTubeQueryChange(event.target.value)}
                    placeholder="輸入影片名稱"
                    aria-label="搜尋 YouTube 影片"
                  />
                </label>
                <label className="top-select" htmlFor={`${idPrefix}-youtube-select`}>
                  <span>YouTube 影片{youtubeQuery.trim() ? `（${matchingCount} 支）` : ""}</span>
                  <select
                    id={`${idPrefix}-youtube-select`}
                    name="selectedVideoId"
                    value={activeVideoId ?? ""}
                    onChange={(event) => onSelectVideo?.(event.target.value || null)}
                    aria-label="選擇 YouTube 影片"
                  >
                    {!activeVideoId && <option value="">{youtubeQuery.trim() && !matchingCount ? "找不到符合的影片" : "請選擇影片"}</option>}
                    {visibleVideoIds.map((videoId) => {
                      const config = youtubeLibrary.videos[videoId];
                      const originalIndex = allVideoIds.indexOf(videoId);
                      const label = config?.title
                        || (config?.titleUnavailable ? "無公開標題（私人或已移除）" : `正在載入名稱 · 影片 ${originalIndex + 1}`);
                      return <option value={videoId} key={videoId}>{label}</option>;
                    })}
                  </select>
                </label>
              </div>
              {youtubeQuery.trim() && !matchingCount && (
                <p className="mode-note" role="status">找不到符合「{youtubeQuery.trim()}」的已配對影片</p>
              )}
              <p className="mode-note">只顯示已配對這份樂譜的影片；按播放後才會開始</p>

              {activeVideoId ? (
                <>
                  <div className="youtube-card">
                    <div className="youtube-player-shell">
                      <YouTubePlayer
                        ref={youtubeRef}
                        videoId={activeVideoId}
                        playlistId={null}
                        knownPlaylistVideoIds={youtubeLibrary.playlistVideoIds}
                        startSeconds={0}
                        requestedRate={youtubeRate}
                        onReady={onPlayerReady}
                        onTime={onPlayerTime}
                        onState={onPlayerState}
                        onRate={onPlayerRate}
                        onVideo={onPlayerVideo}
                        onPlaylist={onPlaylist}
                        onError={onPlayerError}
                      />
                      {youtubeLoading && (
                        <div className="frame-loading" role="status"><span aria-hidden="true" />正在載入 YouTube 影片…</div>
                      )}
                    </div>
                    <small>{youtubeTitlesLoading
                      ? `正在載入 ${youtubeLibrary.playlistVideoIds.length || "播放清單"} 支影片名稱…`
                      : displayedVideoTitle ? `目前影片：${displayedVideoTitle}` : "正在載入影片資訊…"}</small>
                    {canUnbind && (
                      <button
                        type="button"
                        className="quiet-button"
                        disabled={unbindingVideo}
                        onClick={() => void onUnbind()}
                      >{unbindingVideo ? "正在解除配對…" : "解除配對"}</button>
                    )}
                  </div>

                  <div className="now-card youtube-transport-card">
                    <div className="now-copy"><span>YouTube 播放</span><strong>{displayedVideoTitle || "已選擇影片"}</strong><small>獨立控制，可和樂譜同時播放</small></div>
                    <div className="time-readout">
                      <strong>{formatSeconds(youtubeTime)}</strong>
                      <span>/ {formatSeconds(youtubeDuration)}</span>
                    </div>
                    <input
                      id={`${idPrefix}-youtube-timeline`}
                      name="youtubeTime"
                      className="timeline-slider"
                      type="range"
                      min="0"
                      max={youtubeDuration || 1}
                      step=".05"
                      value={Math.max(0, Math.min(youtubeDuration || 1, youtubeTime))}
                      disabled={youtubeLoading}
                      onChange={(event) => onSeekYouTube(Number(event.target.value))}
                      aria-label="YouTube 影片位置"
                    />
                    <div className="transport">
                      <button type="button" onClick={() => onSeekYouTube(Math.max(0, youtubeTime - 5))} disabled={youtubeLoading} aria-label="YouTube 倒退五秒">−5秒</button>
                      <button
                        type="button"
                        className={`play-button${youtubeLoading ? " is-loading" : ""}`}
                        onClick={onToggleYouTubePlayback}
                        disabled={youtubeLoading}
                        aria-busy={youtubeLoading}
                        aria-label={youtubeLoading ? "YouTube 影片載入中" : youtubePlaying ? "暫停 YouTube" : "播放 YouTube"}
                      >{youtubeLoading ? <span className="button-spinner" aria-hidden="true" /> : youtubePlaying ? "Ⅱ" : "▶"}</button>
                      <button type="button" onClick={() => onSeekYouTube(youtubeTime + 5)} disabled={youtubeLoading} aria-label="YouTube 前進五秒">+5秒</button>
                    </div>
                    <div className={`audio-status${youtubeLoading ? " is-loading" : youtubePlaying ? " is-ready" : ""}`} role="status"><span />{youtubeLoading
                      ? "正在載入 YouTube 影片，請稍候…"
                      : "選影片不會自動播放，可與樂譜同時進行"}</div>
                  </div>

                  <div className="control-card youtube-speed-card">
                    <div className="section-heading"><span>YouTube 速度</span><output>{youtubeRate}×</output></div>
                    <div className="rate-options" role="group" aria-label="YouTube 播放速度">
                      {youtubeRates.map((rate) => (
                        <button
                          type="button"
                          className={Math.abs(rate - youtubeRate) < .001 ? "active" : ""}
                          aria-pressed={Math.abs(rate - youtubeRate) < .001}
                          disabled={youtubeLoading}
                          key={rate}
                          onClick={() => onYouTubeRateChange(rate)}
                        >{rate}×</button>
                      ))}
                    </div>
                    <div className="speed-preserved"><span>✓</span>只調整 YouTube，不會改變樂譜播放</div>
                  </div>
                </>
              ) : (
                <div className="player-message" role="status">請先選擇 YouTube 影片；選取後不會自動播放。</div>
              )}
            </>
          )}

          {!youtubeAvailable && !canManageLibrary && !libraryError && (
            <div className="player-message" role="status">這份樂譜尚未配對 YouTube 影片。</div>
          )}

          {canManageLibrary && hasUnpairedVideos && (
            youtubeAvailable && !showPairingForm ? (
              <button
                type="button"
                className="quiet-button youtube-pair-toggle"
                aria-expanded={false}
                onClick={() => onShowPairingForm(true)}
              >＋ 配對其他 YouTube 影片</button>
            ) : (
              <div className="control-card setup-card youtube-pairing-card">
                <div className="section-heading">
                  <span>配對 YouTube 影片</span>
                  {youtubeAvailable ? (
                    <button type="button" className="quiet-button" onClick={() => onShowPairingForm(false)}>收合</button>
                  ) : <small>目前樂譜</small>}
                </div>
                <p className="setup-help">只有你在這裡確認的影片才會出現在播放區。配對代表同一曲目，不同錄音版本的起點仍可能不同。</p>
                <form className="youtube-source-form" onSubmit={(event) => { event.preventDefault(); void onPairVideo(); }}>
                  <label htmlFor={`${idPrefix}-youtube-pairing-search`}>搜尋尚未配對的影片</label>
                  <input
                    id={`${idPrefix}-youtube-pairing-search`}
                    name="pairingQuery"
                    type="search"
                    value={pairingQuery}
                    onChange={(event) => onPairingQueryChange(event.target.value)}
                    placeholder="輸入曲名或影片名稱"
                    aria-label="搜尋要配對的 YouTube 影片"
                  />
                  <select
                    id={`${idPrefix}-youtube-pairing-select`}
                    name="pairingVideoId"
                    value={effectivePairingVideoId}
                    onChange={(event) => onPairingVideoChange(event.target.value)}
                    aria-label="選擇要配對的 YouTube 影片"
                  >
                    <option value="">{unpairedVideoIds.length ? "請選擇影片" : "找不到尚未配對的影片"}</option>
                    {unpairedVideoIds.map((videoId) => (
                      <option value={videoId} key={videoId}>{youtubeLibrary.videos[videoId]?.title || videoId}</option>
                    ))}
                  </select>
                  <button className="primary-button" disabled={savingPairing || !effectivePairingVideoId}>
                    {savingPairing ? "正在配對…" : "配對到這份樂譜"}
                  </button>
                </form>
              </div>
            )
          )}

          {!youtubeAvailable && canManageLibrary && (
            <div className="control-card setup-card youtube-source-card">
              <div className="section-heading"><span>加入 YouTube 影片</span><small>家用 Wi-Fi 設定</small></div>
              <p className="setup-help">貼上單支影片或播放清單。加入後還要明確配對，才會成為這份樂譜的音檔。</p>
              <form className="youtube-source-form" onSubmit={(event) => { event.preventDefault(); void onAddYouTubeSource(); }}>
                <label htmlFor={`${idPrefix}-youtube-source-url`}>YouTube 連結</label>
                <input
                  id={`${idPrefix}-youtube-source-url`}
                  name="youtubeSourceUrl"
                  type="url"
                  inputMode="url"
                  value={youtubeSourceUrl}
                  onChange={(event) => onYouTubeSourceUrlChange(event.target.value)}
                  placeholder="https://www.youtube.com/…"
                  required
                />
                <button className="primary-button" disabled={savingSetup}>{savingSetup ? "正在加入…" : "加入 YouTube 來源"}</button>
              </form>
            </div>
          )}
        </div>
      )}

      {(youtubeOpen || error || notice) && (
        <div className="youtube-messages">
          {error && <div className="player-message error" role="alert">{error}</div>}
          {notice && <div className="player-message" role="status">{notice}</div>}
        </div>
      )}
    </section>
  );
}
