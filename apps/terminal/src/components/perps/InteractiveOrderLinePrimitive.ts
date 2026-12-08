import type { UserRestingOrderDto } from "@meridian/sdk/api-types";
import type {
  IPrimitivePaneRenderer,
  IPrimitivePaneView,
  ISeriesApi,
  ISeriesPrimitive,
  ISeriesPrimitiveAxisView,
  PrimitiveHoveredItem,
  PrimitivePaneViewZOrder,
  SeriesAttachedParameter,
  SeriesType,
  Time,
} from "lightweight-charts";
import type { CanvasTheme } from "../../utils/canvasTheme";
import type { RepriceDraft } from "../../utils/chartMath";
import { decimalsFromTick, formatCompactNumber } from "../../utils/numFormat";

export interface InteractiveOrderLineState {
  marketId: number | null;
  tickUnit: number;
  ownOrders: readonly UserRestingOrderDto[];
  repriceDraft: RepriceDraft | null;
  estLiqPriceUsd: number | null;
  emaRefUsd: number | null;
  emaLabel: string | null;
  shockedMarkUsd: number | null;
  shockLabel: string | null;
}

interface ComputedLineItem {
  id: string;
  kind: "order" | "draft" | "liq" | "ema" | "shock";
  price: number;
  y: number;
  color: string;
  badgeBg: string;
  badgeText: string;
  label: string;
  axisText: string;
  dashed: boolean;
  draggable: boolean;
  order?: UserRestingOrderDto;
}

class OrderLineAxisView implements ISeriesPrimitiveAxisView {
  private readonly item: ComputedLineItem;

  constructor(item: ComputedLineItem) {
    this.item = item;
  }

  public coordinate(): number {
    return this.item.y;
  }

  public text(): string {
    return this.item.axisText;
  }

  public textColor(): string {
    return this.item.badgeText;
  }

  public backColor(): string {
    return this.item.badgeBg;
  }

  public visible(): boolean {
    return Number.isFinite(this.item.y);
  }

  public tickVisible(): boolean {
    return true;
  }
}

class OrderLinePaneRenderer implements IPrimitivePaneRenderer {
  private readonly items: readonly ComputedLineItem[];
  private readonly theme: CanvasTheme;

  constructor(items: readonly ComputedLineItem[], theme: CanvasTheme) {
    this.items = items;
    this.theme = theme;
  }

  public draw(target: Parameters<IPrimitivePaneRenderer["draw"]>[0]): void {
    if (this.items.length === 0) return;

    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      const width = mediaSize.width;
      const height = mediaSize.height;

      for (const item of this.items) {
        if (!Number.isFinite(item.y) || item.y < -16 || item.y > height + 16) continue;
        const y = Math.round(item.y) + 0.5;

        ctx.save();
        ctx.strokeStyle = item.color;
        ctx.lineWidth = item.kind === "draft" ? 1.5 : 1;
        if (item.dashed) {
          ctx.setLineDash(item.kind === "liq" ? [5, 4] : [4, 3]);
        }
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(width, y);
        ctx.stroke();
        ctx.setLineDash([]);

        // Draw crisp pill tag on left or right side of pane
        ctx.font = `600 12px ${this.theme.fontSans}`;
        const textW = Math.ceil(ctx.measureText(item.label).width);
        const padX = 8;
        const pillH = 20;
        const pillW = textW + padX * 2 + (item.draggable ? 10 : 0);
        const pillX = item.kind === "liq" || item.kind === "ema" ? 10 : Math.max(10, width - pillW - 10);
        const pillY = Math.round(y - pillH / 2);

        ctx.fillStyle = item.badgeBg;
        ctx.beginPath();
        const r = 6;
        ctx.roundRect(pillX, pillY, pillW, pillH, r);
        ctx.fill();

        if (item.draggable) {
          // Subtle grip dots indicating vertical drag-to-reprice
          ctx.fillStyle = item.badgeText;
          ctx.globalAlpha = 0.72;
          const gx = pillX + 7;
          ctx.fillRect(gx, pillY + 6, 2, 2);
          ctx.fillRect(gx, pillY + 12, 2, 2);
          ctx.fillRect(gx + 3, pillY + 6, 2, 2);
          ctx.fillRect(gx + 3, pillY + 12, 2, 2);
          ctx.globalAlpha = 1;
        }

        ctx.fillStyle = item.badgeText;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText(item.label, pillX + padX + (item.draggable ? 10 : 0), pillY + pillH / 2 + 0.5);
        ctx.restore();
      }
    });
  }
}

class OrderLinePaneView implements IPrimitivePaneView {
  private items: ComputedLineItem[] = [];
  private theme: CanvasTheme;

  constructor(theme: CanvasTheme) {
    this.theme = theme;
  }

  public update(items: ComputedLineItem[], theme: CanvasTheme): void {
    this.items = items;
    this.theme = theme;
  }

  public zOrder(): PrimitivePaneViewZOrder {
    return "top";
  }

  public renderer(): IPrimitivePaneRenderer | null {
    if (this.items.length === 0) return null;
    return new OrderLinePaneRenderer(this.items, this.theme);
  }
}

/**
 * Owned `lightweight-charts@^5.3.0` Series Primitive displaying:
 * - Resting user limit/pegged orders (`0x30`) with drag-to-reprice support (`[0x10, 0x30]`)
 * - Live drag-to-reprice preview line
 * - Cross-margin estimated liquidation level (`--warn`)
 * - Funding Swap EMA APR line and Stress Sim shocked price reference
 */
export class InteractiveOrderLinePrimitive implements ISeriesPrimitive<Time> {
  private series: ISeriesApi<SeriesType, Time> | null = null;
  private requestUpdateFn: (() => void) | null = null;
  private theme: CanvasTheme;
  private state: InteractiveOrderLineState;
  private computedItems: ComputedLineItem[] = [];
  private axisViewsCache: ISeriesPrimitiveAxisView[] = [];
  private readonly mainPaneView: OrderLinePaneView;

  constructor(initialTheme: CanvasTheme, initialState?: Partial<InteractiveOrderLineState>) {
    this.theme = initialTheme;
    this.state = {
      marketId: initialState?.marketId ?? null,
      tickUnit: initialState?.tickUnit ?? 10_000,
      ownOrders: initialState?.ownOrders ?? [],
      repriceDraft: initialState?.repriceDraft ?? null,
      estLiqPriceUsd: initialState?.estLiqPriceUsd ?? null,
      emaRefUsd: initialState?.emaRefUsd ?? null,
      emaLabel: initialState?.emaLabel ?? null,
      shockedMarkUsd: initialState?.shockedMarkUsd ?? null,
      shockLabel: initialState?.shockLabel ?? null,
    };
    this.mainPaneView = new OrderLinePaneView(initialTheme);
  }

  public attached(param: SeriesAttachedParameter<Time, SeriesType>): void {
    this.series = param.series;
    this.requestUpdateFn = param.requestUpdate;
    this.updateAllViews();
  }

  public detached(): void {
    this.series = null;
    this.requestUpdateFn = null;
    this.computedItems = [];
    this.axisViewsCache = [];
  }

  public setTheme(theme: CanvasTheme): void {
    this.theme = theme;
    this.updateAllViews();
    this.requestUpdateFn?.();
  }

  public setState(next: Partial<InteractiveOrderLineState>): void {
    this.state = { ...this.state, ...next };
    this.updateAllViews();
    this.requestUpdateFn?.();
  }

  public coordinateToPrice(yPx: number): number | null {
    if (!this.series) return null;
    const price = this.series.coordinateToPrice(yPx);
    return price !== null && Number.isFinite(Number(price)) ? Number(price) : null;
  }

  /**
   * Hit-test pointer Y coordinate against resting user order lines for direct on-chart drag-reprice.
   */
  public hitTestOrder(yPx: number, thresholdPx = 10): UserRestingOrderDto | null {
    let bestOrder: UserRestingOrderDto | null = null;
    let bestDist = thresholdPx + 1;
    for (const item of this.computedItems) {
      if (item.kind !== "order" || !item.order || !item.draggable) continue;
      const dist = Math.abs(item.y - yPx);
      if (dist <= thresholdPx && dist < bestDist) {
        bestDist = dist;
        bestOrder = item.order;
      }
    }
    return bestOrder;
  }

  public hitTest(_x: number, y: number): PrimitiveHoveredItem | null {
    const hit = this.hitTestOrder(y, 10);
    if (hit) {
      return {
        cursorStyle: "ns-resize",
        externalId: `order-${hit.orderId}`,
        zOrder: "top",
      };
    }
    for (const item of this.computedItems) {
      if (item.kind !== "order" || !item.order || item.draggable) continue;
      if (Math.abs(item.y - y) <= 10) {
        return {
          cursorStyle: "default",
          externalId: `pegged-order-${item.order.orderId}`,
          zOrder: "top",
        };
      }
    }
    return null;
  }

  public updateAllViews(): void {
    if (!this.series) {
      this.computedItems = [];
      this.axisViewsCache = [];
      this.mainPaneView.update([], this.theme);
      return;
    }

    const dec = decimalsFromTick(this.state.tickUnit, false);
    const fmtPx = (px: number): string =>
      `$${px.toLocaleString("en-US", {
        minimumFractionDigits: dec,
        maximumFractionDigits: dec,
      })}`;

    const items: ComputedLineItem[] = [];

    // 1. Optional Funding Swap EMA APR reference
    if (
      this.state.emaRefUsd !== null &&
      Number.isFinite(this.state.emaRefUsd) &&
      this.state.emaRefUsd > 0
    ) {
      const y = this.series.priceToCoordinate(this.state.emaRefUsd);
      if (y !== null) {
        items.push({
          id: "ema-ref",
          kind: "ema",
          price: this.state.emaRefUsd,
          y: Number(y),
          color: this.theme.o3,
          badgeBg: this.theme.surface3,
          badgeText: this.theme.o3,
          label: this.state.emaLabel ?? "Avg Funding",
          axisText: fmtPx(this.state.emaRefUsd),
          dashed: true,
          draggable: false,
        });
      }
    }

    // 2. Estimated cross-margin liquidation price
    if (
      this.state.estLiqPriceUsd !== null &&
      Number.isFinite(this.state.estLiqPriceUsd) &&
      this.state.estLiqPriceUsd > 0
    ) {
      const y = this.series.priceToCoordinate(this.state.estLiqPriceUsd);
      if (y !== null) {
        items.push({
          id: "est-liq",
          kind: "liq",
          price: this.state.estLiqPriceUsd,
          y: Number(y),
          color: this.theme.warn,
          badgeBg: this.theme.warn,
          badgeText: this.theme.onFill,
          label: `\u25B2 Liq ${fmtPx(this.state.estLiqPriceUsd)}`,
          axisText: `Liq ${fmtPx(this.state.estLiqPriceUsd)}`,
          dashed: true,
          draggable: false,
        });
      }
    }

    // 3. Stress Sim shocked mark preview
    if (
      this.state.shockedMarkUsd !== null &&
      Number.isFinite(this.state.shockedMarkUsd) &&
      this.state.shockedMarkUsd > 0
    ) {
      const y = this.series.priceToCoordinate(this.state.shockedMarkUsd);
      if (y !== null) {
        items.push({
          id: "shock-sim",
          kind: "shock",
          price: this.state.shockedMarkUsd,
          y: Number(y),
          color: this.theme.noonFocus,
          badgeBg: this.theme.noon,
          badgeText: this.theme.onNoon,
          label: this.state.shockLabel ?? `Sim ${fmtPx(this.state.shockedMarkUsd)}`,
          axisText: fmtPx(this.state.shockedMarkUsd),
          dashed: true,
          draggable: false,
        });
      }
    }

    // 4. Resting user orders (`0x30`) for active market
    const marketOrders = this.state.ownOrders.filter(
      (o) => this.state.marketId !== null && o.marketId === this.state.marketId
    );
    for (const ord of marketOrders) {
      const price = Number(BigInt(ord.priceMicroUsdc || "0")) / 1_000_000;
      if (!Number.isFinite(price) || price <= 0) continue;
      const y = this.series.priceToCoordinate(price);
      if (y === null) continue;
      const isBuy = ord.side === "buy";
      const isPegged = Boolean(ord.isOraclePegged);
      const qtyNum = Number(ord.qtyLots || "0");
      const sideText = isBuy ? "Bid" : "Ask";
      items.push({
        id: `ord-${ord.orderId}`,
        kind: "order",
        price,
        y: Number(y),
        color: isBuy ? this.theme.zenith : this.theme.nadir,
        badgeBg: isBuy ? this.theme.zenith : this.theme.nadir,
        badgeText: this.theme.onFill,
        label: isPegged
          ? `${sideText} ${formatCompactNumber(qtyNum)} \u00B7 Oracle Peg \u00B7 edit offset`
          : `${sideText} ${formatCompactNumber(qtyNum)} \u00B7 ${fmtPx(price)}`,
        axisText: fmtPx(price),
        dashed: true,
        draggable: !isPegged,
        order: ord,
      });
    }

    // 5. Active drag-to-reprice draft target line
    if (this.state.repriceDraft) {
      const draftPx = Number(this.state.repriceDraft.toPriceMicro) / 1_000_000;
      const y = this.series.priceToCoordinate(draftPx);
      if (y !== null) {
        items.push({
          id: `draft-${this.state.repriceDraft.order.orderId}`,
          kind: "draft",
          price: draftPx,
          y: Number(y),
          color: this.theme.noonFocus,
          badgeBg: this.theme.noon,
          badgeText: this.theme.onNoon,
          label: `Reprice \u2192 ${fmtPx(draftPx)}`,
          axisText: fmtPx(draftPx),
          dashed: true,
          draggable: false,
        });
      }
    }

    this.computedItems = items;
    this.mainPaneView.update(items, this.theme);
    this.axisViewsCache = items.map((item) => new OrderLineAxisView(item));
  }

  public paneViews(): readonly IPrimitivePaneView[] {
    return [this.mainPaneView];
  }

  public priceAxisViews(): readonly ISeriesPrimitiveAxisView[] {
    return this.axisViewsCache;
  }
}
