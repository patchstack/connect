import { parse } from 'lib';
export default async function handler(req, res) {
  await null;
  res.json({ out: parse(req.query.q ?? 'ok') });
}
