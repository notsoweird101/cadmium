'use client';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Sun, Moon, MessageCircle, Plus } from 'lucide-react';
import { Brand } from './brand';
import { useApp } from './providers';
import { AccountNav } from './account-nav';
import { NotificationBell } from './live-inbox';
export function PlatformHeader() {
  const { theme, toggleTheme } = useApp();
  const path = usePathname();
  return <header className="platform-header"><Brand />
    <nav aria-label="Main navigation">
      <Link href="/explore" className={path === '/explore' ? 'active' : ''}>Explore</Link>
      <Link href="/dashboard" className={path === '/dashboard' ? 'active' : ''}>Your workspace</Link>
      <Link href="/people" className={path === '/people' ? 'active' : ''}>People</Link>
      <Link href="/chat" className={`cadmium-chat-nav ${path === '/chat' ? 'active' : ''}`}>Chat</Link>
    </nav>
    <div className="header-actions"><Link className="icon-button cadmium-chat-shortcut" aria-label="Chat" href="/chat"><MessageCircle size={17} /></Link><NotificationBell />
      <button className="icon-button theme-toggle" aria-label="Toggle color theme" onClick={toggleTheme}>{theme === 'dark' ? <Sun size={18} /> : <Moon size={18} />}</button><Link className="button small secondary upload-nav" href="/upload"><Plus size={15} /> Upload model</Link><AccountNav/>
    </div>
  </header>;
}