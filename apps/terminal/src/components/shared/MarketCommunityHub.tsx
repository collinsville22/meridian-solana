import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight, MessageSquare, Newspaper, RefreshCw, Send, ThumbsUp } from "lucide-react";
import { resolveNetworkConfig } from "../../config/networks";
import "../../styles/community.css";

export type CommunityStance = "bullish" | "bearish" | "research";

export interface CommunityPost {
  readonly id: string;
  readonly marketKey: string;
  readonly author: string;
  readonly walletShort: string;
  readonly stance: CommunityStance;
  readonly body: string;
  readonly sourceUrl?: string;
  readonly holderLabel?: string;
  readonly createdAtMs: number;
  readonly upvotes: number;
}

export interface CommunitySentiment {
  readonly total: number;
  readonly bullish: number;
  readonly bearish: number;
  readonly research: number;
  readonly bullishPct: number;
  readonly bearishPct: number;
}

export interface LiveNewsArticle {
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly publisher: string;
  readonly publishedAtMs: number;
  readonly thumbnailUrl?: string;
  readonly source: "yahoo" | "google-news";
}

export interface MarketCommunityHubProps {
  readonly marketKey: string;
  readonly symbol: string;
  readonly title?: string;
  readonly category?: string;
  readonly gatewayUrl?: string;
  readonly walletPubkey?: string | null;
  readonly holderLabel?: string;
  readonly mode?: "chat" | "news" | "split";
}

function formatRelativeTime(tsMs: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - tsMs) / 1_000));
  if (diffSec < 60) return "just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

function stanceDisplayLabel(stance: CommunityStance): string {
  if (stance === "bullish") return "Bullish / Yes";
  if (stance === "bearish") return "Bearish / No";
  return "Research";
}

function safeDisplayHost(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "Source";
  }
}

export const MarketCommunityHub: React.FC<MarketCommunityHubProps> = ({
  marketKey,
  symbol,
  title = "",
  category = "all",
  gatewayUrl = "",
  walletPubkey = null,
  holderLabel,
  mode = "split",
}) => {
  const apiBase = (gatewayUrl || resolveNetworkConfig().gatewayUrl).replace(/\/+$/, "");

  const [posts, setPosts] = useState<readonly CommunityPost[]>([]);
  const [sentiment, setSentiment] = useState<CommunitySentiment>({
    total: 0,
    bullish: 0,
    bearish: 0,
    research: 0,
    bullishPct: 50,
    bearishPct: 50,
  });
  const [stanceFilter, setStanceFilter] = useState<"all" | CommunityStance>("all");
  const [draftStance, setDraftStance] = useState<CommunityStance>("bullish");
  const [draftBody, setDraftBody] = useState<string>("");
  const [draftSourceUrl, setDraftSourceUrl] = useState<string>("");
  const [posting, setPosting] = useState<boolean>(false);
  const [postError, setPostError] = useState<string | null>(null);
  const [votedIds, setVotedIds] = useState<ReadonlySet<string>>(() => new Set());

  const [newsItems, setNewsItems] = useState<readonly LiveNewsArticle[]>([]);
  const [newsQuery, setNewsQuery] = useState<string>("");
  const [newsLoading, setNewsLoading] = useState<boolean>(false);

  const showChat = mode === "chat" || mode === "split";
  const showNews = mode === "news" || mode === "split";
  const mountedRef = useRef<boolean>(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const fetchNews = useCallback(async () => {
    if (!showNews || !mountedRef.current) return;
    setNewsLoading(true);
    const qs = new URLSearchParams();
    if (symbol) qs.set("q", symbol);
    if (title) qs.set("title", title);
    if (category) qs.set("category", category);
    qs.set("limit", "8");
    const endpoint = `${apiBase}/api/news?${qs.toString()}`;
    try {
      const res = await fetch(endpoint);
      if (!res.ok || !mountedRef.current) return;
      const json = (await res.json()) as {
        ok?: boolean;
        query?: string;
        items?: LiveNewsArticle[];
      };
      if (mountedRef.current && json.ok && Array.isArray(json.items)) {
        setNewsItems(json.items);
        if (json.query) setNewsQuery(json.query);
      }
    } catch {
      // Non-fatal offline state
    } finally {
      if (mountedRef.current) setNewsLoading(false);
    }
  }, [apiBase, symbol, title, category, showNews]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    let alive = true;
    if (!showChat) return;
    const qs = new URLSearchParams();
    if (symbol) qs.set("symbol", symbol);
    if (title) qs.set("title", title);
    const endpoint = `${apiBase}/api/markets/${encodeURIComponent(marketKey)}/discussion?${qs.toString()}`;
    void fetch(endpoint)
      .then((r) => (r.ok ? r.json() : null))
      .then((json: { ok?: boolean; posts?: CommunityPost[]; sentiment?: CommunitySentiment } | null) => {
        if (!alive || !json?.ok || !Array.isArray(json.posts)) return;
        setPosts(json.posts);
        if (json.sentiment) setSentiment(json.sentiment);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [apiBase, marketKey, symbol, title, showChat]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    void fetchNews();
  }, [fetchNews]);

  const filteredPosts = useMemo(() => {
    if (stanceFilter === "all") return posts;
    return posts.filter((p) => p.stance === stanceFilter);
  }, [posts, stanceFilter]);

  const handleSubmitPost = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = draftBody.trim();
    if (trimmed.length < 3 || posting) return;
    setPosting(true);
    setPostError(null);
    const authorName = walletPubkey
      ? `${walletPubkey.slice(0, 4)}…${walletPubkey.slice(-4)}`
      : "trader.sol";
    try {
      const res = await fetch(
        `${apiBase}/api/markets/${encodeURIComponent(marketKey)}/discussion`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            body: trimmed,
            stance: draftStance,
            author: authorName,
            wallet: walletPubkey ?? "",
            holderLabel,
            sourceUrl: draftSourceUrl.trim() || undefined,
            symbol,
            title,
          }),
        }
      );
      const json = (await res.json()) as {
        ok?: boolean;
        error?: string;
        post?: CommunityPost;
        sentiment?: CommunitySentiment;
      };
      if (!res.ok || !json.ok || !json.post) {
        setPostError(json.error ?? "Unable to publish note right now.");
        return;
      }
      setPosts((prev) => [json.post!, ...prev]);
      if (json.sentiment) setSentiment(json.sentiment);
      setDraftBody("");
      setDraftSourceUrl("");
    } catch {
      setPostError("Network offline — connect to live indexer to publish.");
    } finally {
      setPosting(false);
    }
  };

  const handleUpvote = async (postId: string) => {
    if (votedIds.has(postId)) return;
    setVotedIds((prev) => {
      const next = new Set(prev);
      next.add(postId);
      return next;
    });
    setPosts((prev) =>
      prev.map((p) => (p.id === postId ? { ...p, upvotes: p.upvotes + 1 } : p))
    );
    try {
      await fetch(
        `${apiBase}/api/markets/${encodeURIComponent(marketKey)}/discussion/${encodeURIComponent(postId)}/upvote`,
        { method: "POST" }
      );
    } catch {
      // Optimistic count kept locally
    }
  };

  const chatPanel = (
    <section className="mch-panel" aria-label={`Research and sentiment chat for ${symbol}`}>
      <div className="mch-head">
        <div className="mch-title-group">
          <MessageSquare size={16} strokeWidth={1.75} aria-hidden="true" />
          <h3 className="mch-title">{`${symbol} Research & Sentiment`}</h3>
        </div>
        <span className="chip num">{`${sentiment.total} notes`}</span>
      </div>

      {/* Live Community Sentiment Split Bar */}
      <div className="mch-sentiment-box" aria-label="Community sentiment breakdown">
        <div className="mch-sentiment-labels num">
          <span className="tone-zenith">{`Bullish ${sentiment.bullishPct}% (${sentiment.bullish})`}</span>
          <span className="label-meta">{`${sentiment.research} research`}</span>
          <span className="tone-nadir">{`Bearish ${sentiment.bearishPct}% (${sentiment.bearish})`}</span>
        </div>
        <svg
          className="mch-sentiment-svg"
          viewBox="0 0 100 8"
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          <rect x="0" y="0" width={sentiment.bullishPct} height="8" fill="var(--zenith)" />
          <rect
            x={sentiment.bullishPct}
            y="0"
            width={Math.max(0, 100 - sentiment.bullishPct)}
            height="8"
            fill="var(--nadir)"
          />
        </svg>
      </div>

      {/* Thesis & Sentiment Composer */}
      <form className="mch-composer" onSubmit={(e) => void handleSubmitPost(e)}>
        <div className="mch-composer-top">
          <div className="mch-filter-row" role="group" aria-label="Choose your stance">
            {(["bullish", "bearish", "research"] as const).map((st) => (
              <button
                key={st}
                type="button"
                className={`mch-pill is-${st}${draftStance === st ? " is-active" : ""}`}
                onClick={() => setDraftStance(st)}
              >
                {stanceDisplayLabel(st)}
              </button>
            ))}
          </div>
          {holderLabel && <span className="mch-holder-chip">{holderLabel}</span>}
        </div>

        <textarea
          className="mch-textarea"
          aria-label="Share your thesis, research, or catalyst"
          placeholder={`Share your ${symbol} thesis, catalyst, or hedge rationale...`}
          maxLength={600}
          value={draftBody}
          onChange={(e) => setDraftBody(e.target.value)}
        />

        <div className="mch-composer-foot">
          <input
            type="url"
            className="mch-source-input"
            aria-label="Optional HTTPS source or chart link"
            placeholder="Optional HTTPS research, tweet, or chart link..."
            value={draftSourceUrl}
            onChange={(e) => setDraftSourceUrl(e.target.value)}
          />
          <button
            type="submit"
            className="btn btn-sm btn-noon"
            disabled={posting || draftBody.trim().length < 3}
          >
            <Send size={13} strokeWidth={1.75} aria-hidden="true" />
            <span>{posting ? "Posting…" : "Post Thesis"}</span>
          </button>
        </div>
        {postError && <div className="label-meta tone-nadir">{postError}</div>}
      </form>

      {/* Filter Pills */}
      <div className="mch-filter-row" role="tablist" aria-label="Filter discussion posts">
        {(
          [
            { id: "all", label: "All" },
            { id: "bullish", label: "Bullish" },
            { id: "bearish", label: "Bearish" },
            { id: "research", label: "Research" },
          ] as const
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={stanceFilter === tab.id}
            className={`mch-pill${stanceFilter === tab.id ? " is-active" : ""}`}
            onClick={() => setStanceFilter(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* Posts Feed */}
      <div className="mch-post-list">
        {filteredPosts.length === 0 ? (
          <div className="label-meta">No thesis notes in this filter yet. Be the first to post.</div>
        ) : (
          filteredPosts.map((post) => {
            const voted = votedIds.has(post.id);
            return (
              <article key={post.id} className="mch-post-card">
                <div className="mch-post-head">
                  <div className="mch-author-row">
                    <span className="mch-author-name">{post.author}</span>
                    <span className="mch-wallet-tag">{post.walletShort}</span>
                    {post.holderLabel && <span className="mch-holder-chip">{post.holderLabel}</span>}
                    <span className="label-meta">{formatRelativeTime(post.createdAtMs)}</span>
                  </div>
                  <span className={`mch-stance-badge is-${post.stance}`}>
                    {stanceDisplayLabel(post.stance)}
                  </span>
                </div>

                <p className="mch-post-body">{post.body}</p>

                <div className="mch-post-foot">
                  {post.sourceUrl ? (
                    <a
                      href={post.sourceUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="mch-source-link"
                    >
                      <span>{safeDisplayHost(post.sourceUrl)}</span>
                      <ArrowUpRight size={12} aria-hidden="true" />
                    </a>
                  ) : (
                    <span />
                  )}
                  <button
                    type="button"
                    className={`mch-upvote-btn num${voted ? " is-voted" : ""}`}
                    onClick={() => void handleUpvote(post.id)}
                  >
                    <ThumbsUp size={12} strokeWidth={1.75} aria-hidden="true" />
                    <span>{post.upvotes}</span>
                  </button>
                </div>
              </article>
            );
          })
        )}
      </div>
    </section>
  );

  const newsPanel = (
    <section className="mch-panel" aria-label={`Live market news for ${symbol}`}>
      <div className="mch-head">
        <div className="mch-title-group">
          <Newspaper size={16} strokeWidth={1.75} aria-hidden="true" />
          <h3 className="mch-title">{`${symbol} Live News & Catalysts`}</h3>
        </div>
        <button
          type="button"
          className="btn btn-sm btn-ghost"
          disabled={newsLoading}
          onClick={() => void fetchNews()}
        >
          <RefreshCw size={13} strokeWidth={1.75} aria-hidden="true" />
          <span>{newsLoading ? "Updating…" : "Refresh"}</span>
        </button>
      </div>

      {newsQuery && (
        <div className="label-meta">{`Real-time headlines matching "${newsQuery}"`}</div>
      )}

      <div className="mch-news-list">
        {newsItems.length === 0 ? (
          <div className="label-meta">
            {newsLoading
              ? "Fetching live headlines across Yahoo Finance & Google News…"
              : "No live headlines returned yet — click Refresh to retry."}
          </div>
        ) : (
          newsItems.map((item) => (
            <a
              key={item.id}
              href={item.url}
              target="_blank"
              rel="noopener noreferrer"
              className="mch-news-card"
            >
              <div className="mch-news-copy">
                <div className="mch-news-meta">
                  <span className="mch-news-pub">{item.publisher}</span>
                  <span aria-hidden="true">{"·"}</span>
                  <span>{formatRelativeTime(item.publishedAtMs)}</span>
                </div>
                <h4 className="mch-news-title">{item.title}</h4>
              </div>
              {item.thumbnailUrl ? (
                <img
                  src={item.thumbnailUrl}
                  alt=""
                  width={72}
                  height={54}
                  loading="lazy"
                  referrerPolicy="no-referrer"
                  className="mch-news-thumb"
                />
              ) : (
                <ArrowUpRight size={15} strokeWidth={1.75} aria-hidden="true" />
              )}
            </a>
          ))
        )}
      </div>
    </section>
  );

  if (mode === "chat") return <div className="mch-wrap">{chatPanel}</div>;
  if (mode === "news") return <div className="mch-wrap">{newsPanel}</div>;
  return <div className="mch-split-grid">{chatPanel}{newsPanel}</div>;
};
