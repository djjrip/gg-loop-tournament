'use client';

import React, { createContext, useContext, useState, useEffect } from 'react';

export interface UserProfile {
  id: string;
  gamertag: string;
  name: string;
  email: string;
  role: 'founder' | 'admin' | 'player' | 'guest';
  points: number;
  rank: string;
  badge: string;
  registeredGame?: string;
  ticketCode?: string;
  claimedRewards: Array<{
    id: string;
    title: string;
    code: string;
    pointsSpent: number;
    claimedAt: string;
  }>;
}

const GUEST_PROFILE: UserProfile = {
  id: 'guest',
  gamertag: 'Guest Gamer',
  name: 'Guest Player',
  email: '',
  role: 'guest',
  points: 0,
  rank: 'Unranked',
  badge: 'Visitor',
  claimedRewards: [],
};

interface AuthContextType {
  user: UserProfile;
  isLoggedIn: boolean;
  isFounder: boolean;
  login: (gamertag: string, email: string, game?: string) => void;
  logout: () => void;
  addPoints: (amount: number, reason: string) => void;
  redeemReward: (rewardId: string, title: string, cost: number) => { success: boolean; code?: string; error?: string };
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<UserProfile>(GUEST_PROFILE);

  useEffect(() => {
    try {
      const saved = localStorage.getItem('ggloop_active_user');
      if (saved) {
        const parsed = JSON.parse(saved) as Partial<UserProfile>;
        if (parsed && typeof parsed === 'object' && parsed.role !== 'founder' && parsed.role !== 'admin') {
          setUser({
            ...GUEST_PROFILE,
            ...parsed,
            role: parsed.role === 'player' ? 'player' : 'guest',
            claimedRewards: Array.isArray(parsed.claimedRewards) ? parsed.claimedRewards : [],
          });
          return;
        }
        localStorage.removeItem('ggloop_active_user');
      }
      setUser(GUEST_PROFILE);
    } catch {
      setUser(GUEST_PROFILE);
    }
  }, []);

  const saveUser = (u: UserProfile) => {
    setUser(u);
    try {
      localStorage.setItem('ggloop_active_user', JSON.stringify(u));
    } catch {}
  };

  const login = (gamertag: string, email: string, game: string = 'Valorant') => {
    const newUser: UserProfile = {
      id: `usr_${Date.now()}`,
      gamertag: gamertag.trim().slice(0, 40),
      name: gamertag.trim().slice(0, 80),
      email: email.trim().slice(0, 254),
      role: 'player',
      points: 500, // Starter bonus
      rank: 'Silver Division II',
      badge: 'Verified Competitor',
      registeredGame: game,
      ticketCode: `GGLOOP-${game.substring(0, 3).toUpperCase()}-${Math.floor(100000 + Math.random() * 900000)}`,
      claimedRewards: [],
    };
    saveUser(newUser);
  };

  const logout = () => {
    setUser(GUEST_PROFILE);
    try {
      localStorage.removeItem('ggloop_active_user');
    } catch {}
  };

  const addPoints = (amount: number, reason: string) => {
    void reason;
    setUser((prev) => {
      const updated = { ...prev, points: prev.points + amount };
      try {
        localStorage.setItem('ggloop_active_user', JSON.stringify(updated));
      } catch {}
      return updated;
    });
  };

  const redeemReward = (rewardId: string, title: string, cost: number) => {
    if (user.points < cost) {
      return { success: false, error: 'Insufficient GG Points balance.' };
    }
    const voucherCode = `GIFT-${rewardId.toUpperCase().slice(0, 4)}-${Math.floor(100000 + Math.random() * 900000)}`;
    const newClaim = {
      id: `claim_${Date.now()}`,
      title,
      code: voucherCode,
      pointsSpent: cost,
      claimedAt: new Date().toISOString(),
    };

    const updated: UserProfile = {
      ...user,
      points: user.points - cost,
      claimedRewards: [newClaim, ...(user.claimedRewards || [])],
    };

    saveUser(updated);
    return { success: true, code: voucherCode };
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        isLoggedIn: user.role !== 'guest',
        // Administrative privileges are enforced strictly server-side (see /admin).
        isFounder: false,
        login,
        logout,
        addPoints,
        redeemReward,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
