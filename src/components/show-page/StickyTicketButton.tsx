'use client';

import type { ComponentProps } from 'react';
import TicketButtonsAB from '@/components/TicketButtonsAB';

type Props = Omit<ComponentProps<typeof TicketButtonsAB>,
  'officialUrl' | 'pageType' | 'buttonClassName' | 'splitVariant' | 'primaryButtonClassName' | 'secondaryAfter' | 'label' | 'placement'>;

/**
 * The Tickets button in the bar that follows you down a show page (BRO-9722).
 * Seller choice, affiliate link and the closed / not-on-sale rules all come
 * from TicketButtonsAB, so it always matches the main button. The official
 * site is left out on purpose: "Tickets" must lead to tickets.
 *
 * The gold pill is 32px, the height of the score badge beside it (owner,
 * 2026-12-23: the 44px version was too tall). The link around it stays 44px
 * so it is still easy to tap.
 */
export default function StickyTicketButton(props: Props) {
  // Checked here, before TicketButtonsAB reads its A/B flag: reading it counts as seeing the test.
  if (props.showStatus === 'closed' || props.ticketLinks.length === 0) return null;
  return (
    <TicketButtonsAB
      {...props}
      pageType="show"
      placement="sticky_header"
      buttonClassName="group/sticky flex-shrink-0 inline-flex items-center h-11 -my-1.5 !shadow-none rounded-lg"
      label={(
        <span className="inline-flex items-center h-8 px-3.5 rounded-lg bg-gradient-cta text-white text-shadow-cta font-bold text-sm leading-none whitespace-nowrap transition-shadow group-hover/sticky:shadow-glow-sm">
          Tickets<span className="sr-only"> for {props.showName}</span>
        </span>
      )}
    />
  );
}
