import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { isAdmin } from '@/lib/admin-auth';
import Dashboard from './Dashboard';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Dashboard', robots: { index: false, follow: false } };

export default async function AdminDashboardPage() {
  // Plain 404, like every admin page: no form that says there is something here.
  if (!(await isAdmin())) notFound();
  return (
    <div className="min-h-screen bg-surface text-gray-400">
      <div className="max-w-6xl mx-auto px-4 sm:px-6 pt-6 sm:pt-10 pb-16">
        <Dashboard />
        <p className="text-sm text-fg-muted mt-10">
          More detail: <Link href="/admin/finances" className="text-brand hover:underline">Finances</Link>, <Link href="/admin/accounts" className="text-brand hover:underline">Accounts</Link>, <Link href="/admin/traffic" className="text-brand hover:underline">Traffic</Link>
        </p>
      </div>
    </div>
  );
}
