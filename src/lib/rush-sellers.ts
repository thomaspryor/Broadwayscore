import { isAccessLabel } from '../../scripts/lib/special-lottery.js';
export { anyRush } from '../../scripts/lib/special-lottery.js';

type Rush = { price?: number | null; platform?: string | null; location?: string | null } | null | undefined;

// Stored names can start lower case ("show website").
const capital = (label: string) => label.charAt(0).toUpperCase() + label.slice(1);

/** Sold at the theater's own window: a place is given, or no online seller is. */
export const rushAtBoxOffice = (rush: Rush) => !!rush && (!!rush.location?.trim() || !rush.platform);

export const rushHeading = (rush: Rush) => (rushAtBoxOffice(rush) ? 'Box Office Rush' : 'Rush Tickets');

/** Where the general rush is bought, spelled out for a card: the window's address or the online seller. */
export const rushPlace = (rush: Rush) => rush?.location?.trim() || (rushAtBoxOffice(rush) ? 'Box office' : capital(rush!.platform!));

// Where each rush is bought, as the rush tables print it. An online-only rush names its
// seller, and one seller is never printed twice. The phone row has one price, the lowest,
// so it names the seller of that price (The Great Gatsby: $25 is the student rush, not the box office's $40).
export function rushSellers(data: { rush?: Rush; digitalRush?: Rush; studentRush?: Rush }) {
  const general = !data.rush ? null : rushAtBoxOffice(data.rush) ? 'Box Office' : capital(data.rush.platform!);
  const digital = data.digitalRush ? capital(data.digitalRush.platform || 'Digital') : null;
  const options = [[general, data.rush], [digital, data.digitalRush], [data.studentRush ? 'Student' : null, data.studentRush]] as const;
  const [phone] = options.filter(([label]) => label)
    .map(([label, rush]) => [label, rush?.price ?? Infinity] as const)
    .reduce((best, next) => (next[1] < best[1] ? next : best), [general || digital || (data.studentRush ? 'Student' : null), Infinity] as const);
  return { general, digital: digital === general ? null : digital, phone };
}

type Lottery = { price?: number | null; platform?: string | null; name?: string | null } | null | undefined;
type LotteryData = { lottery?: Lottery; specialLottery?: Lottery } | null | undefined;

/** The one lottery price a list has room for: the lowest a reader can win. */
export function lotteryPrice(data: LotteryData): number | undefined {
  const prices = [data?.lottery?.price, data?.specialLottery?.price].filter((p): p is number => typeof p === 'number' && !Number.isNaN(p));
  return prices.length ? Math.min(...prices) : undefined;
}

/** Who runs the lottery that price belongs to: LincTix is $35, the $49 Telecharge lottery beside it is another entry. */
export function lotteryOwner(data: LotteryData): string | undefined {
  const { lottery, specialLottery } = data ?? {};
  const special = !!specialLottery && (!lottery || (specialLottery.price ?? Infinity) < (lottery.price ?? Infinity));
  return (special ? !lottery && specialLottery.platform || specialLottery.name : lottery?.platform) || undefined;
}

/** The price for a chip that says only "$15 Lottery". HipTix, LincTix and the like need a membership
 *  or an age, so they never stand in for the lottery there. */
export function openLotteryPrice(data: LotteryData): number | undefined {
  const special = data?.specialLottery;
  return lotteryPrice({ lottery: data?.lottery, specialLottery: special && !isAccessLabel(special.name) ? special : null });
}
