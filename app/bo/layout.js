import { assertDesk } from '@/lib/desk-guard';
import { DeskAuthProvider } from '@/components/DeskAuth';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

export default async function BoLayout({ children }) {
  await assertDesk('bo');
  return <DeskAuthProvider role="bo">{children}</DeskAuthProvider>;
}
