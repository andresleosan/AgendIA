import type { Metadata } from 'next';
import { AgendiaAdmin } from '@/components/admin-agendia';

export const metadata: Metadata = {
  title: 'Administración · AgendIA',
  robots: { index: false, follow: false },
};

export default function AdminPage() {
  return <AgendiaAdmin />;
}
