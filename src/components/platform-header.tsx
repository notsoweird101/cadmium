'use client';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { ArrowUpRight, Sun, Moon, UserRound, Plus } from 'lucide-react';
import { Brand } from './brand';
import { useApp } from './providers';
export function PlatformHeader() {
  const { user, theme, toggleTheme } = useApp(); const path = usePathname();
  return <header className="platform-header"><Brand /><nav aria-label="Main navigation"><Link href="/explore" className={path === '/explore' ? 'active' : ''}>Explore</Link><Link href="/dashboard" className={path === '/dashboard' ? 'active' : ''}>Your workspace</Link></nav>
    <div className="header-actions"><button className="icon-button theme-toggle" aria-label="Toggle color theme" onClick={toggleTheme}>{theme === 'dark' ? <Sun size={18} /> : <Moon size={18} />}</button><Link className="button small secondary upload-nav" href="/upload"><Plus size={15} /> Upload model</Link><Link href={user ? '/dashboard' : '/sign-in'} className="sign-in-link">{user ? <UserRound size={18} /> : <>Sign in <ArrowUpRight size={15} /></>}</Link></div>
  </header>;
}