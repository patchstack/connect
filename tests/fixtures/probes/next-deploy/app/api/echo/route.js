import { parse } from 'lib';
export async function GET(request) {
  await null;
  return Response.json({ out: parse(new URL(request.url).searchParams.get('q') ?? 'ok') });
}
