'use client';

import { useEffect, useState } from 'react';
import { useRouter, usePathname } from 'next/navigation';
import { RiLoader4Line } from '@remixicon/react';
import { getCurrentUser, logoutDirect, setToken, type AuthUser } from '@/lib/auth-store';
import { Sidebar } from './sidebar';
import { SseProvider } from './sse-context';

const RESTRICTED_PATHS = ['/', '/devices', '/config', '/users'];

export function DashboardLayout({ children }: { children: React.ReactNode }) {
    const [loading, setLoading] = useState(true);
    const [user, setUser] = useState<AuthUser | null>(null);
    const router = useRouter();
    const pathname = usePathname();

    const isLogin = pathname === '/login';

    useEffect(() => {
        if (isLogin) {
            setLoading(false);
            return;
        }

        let cancelled = false;
        setLoading((prev) => (user ? prev : true));

        const checkAuth = async () => {
            try {
                const userData = await getCurrentUser();
                if (cancelled) return;

                if (!userData) {
                    setUser(null);
                    setToken(null);
                    router.replace('/login');
                    return;
                }

                setUser(userData);

                // RBAC: If not superuser, only allow /docs
                if (!userData.is_superuser && RESTRICTED_PATHS.includes(pathname)) {
                    router.replace('/docs');
                    return;
                }

                setLoading(false);
            } catch (err) {
                if (cancelled) return;
                console.error('Auth verification failed:', err);
                setUser(null);
                setToken(null);
                router.replace('/login');
            }
        };

        checkAuth();

        return () => {
            cancelled = true;
        };
    }, [router, isLogin, pathname]);

    const handleLogout = async () => {
        try {
            await logoutDirect();
        } catch (err) {
            console.error('Logout failed:', err);
            setToken(null);
        } finally {
            setUser(null);
            router.replace('/login');
        }
    };

    if (isLogin) {
        return <>{children}</>;
    }

    if (loading || !user) {
        return (
            <div className="w-full h-screen bg-background flex flex-col gap-4 items-center justify-center text-muted-foreground">
                <RiLoader4Line className="animate-spin" size={24} />
                <p className="text-[10px] uppercase font-mono tracking-widest">SYS_INIT :: VERIFY_CREDENTIALS</p>
            </div>
        );
    }

    return (
        <SseProvider>
            <div className="flex w-full h-screen bg-background text-foreground font-mono selection:bg-foreground selection:text-background flex-row">
                <Sidebar user={user} onLogout={handleLogout} />
                <main className="flex-1 overflow-y-auto">
                    {children}
                </main>
            </div>
        </SseProvider>
    );
}
