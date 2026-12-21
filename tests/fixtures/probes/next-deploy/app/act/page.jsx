import { parse } from 'lib';
async function act(form) {
  'use server';
  await null;
  console.log('action', parse(String(form.get('q') ?? 'ok')));
}
export default function Page() {
  return <form action={act}><input name="q" /><button>go</button></form>;
}
