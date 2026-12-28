import product from '../../../../brand/product.json'

export function Brand({ href }: { href: string }) {
  const { primary, accent } = product.wordmark
  return <a className="site-brand" href={href}>{primary} <span>{accent}</span></a>
}
