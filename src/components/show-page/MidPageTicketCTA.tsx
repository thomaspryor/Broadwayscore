'use client';

import { useEffect, useRef } from 'react';
import TicketButtonsAB from '@/components/TicketButtonsAB';

type Props = Omit<React.ComponentProps<typeof TicketButtonsAB>, 'pageType'>;

export default function MidPageTicketCTA(props: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const available = props.showStatus !== 'closed' && props.ticketLinks.length > 0 &&
    (props.showStatus !== 'announced' || props.ticketLinks.some(link => link.priceFrom != null));

  useEffect(() => {
    if (!available || !ref.current || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      window.posthog?.capture('ticket_cta_viewed', { show_id: props.showId, placement: 'mid_page' });
      observer.disconnect();
    }, { threshold: 0.5 });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [available, props.showId]);

  if (!available) return null;
  return (
    <div ref={ref} className="mb-5 sm:mb-8">
      <TicketButtonsAB {...props} pageType="show" placement="mid_page" />
    </div>
  );
}
