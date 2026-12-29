// Server component only. Never pass the full calendar or curtain index to the client.
import showtimeIdsData from '../../data/todaytix-showtimes.json';
import { bookingResolver } from './showtime-booking';

export const getBookingTimes = bookingResolver(showtimeIdsData as unknown as Parameters<typeof bookingResolver>[0]);
