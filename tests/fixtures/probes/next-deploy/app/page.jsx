import { parse } from 'lib';
export const dynamic = 'force-dynamic';
export default async function Page({ searchParams }) {
  const q = (await searchParams).q ?? 'ok';
  return <p>page {parse(q)}</p>;
}
