'use server';

import { SupabaseServerClient as supabase } from '@/lib/API/Services/init/supabase';
import { PostgrestSingleResponse } from '@supabase/supabase-js';

interface ProfileUpdatePropsI {
  id: string;
  display_name: string;
}

export const SupabaseProfileUpdate = async ({
  id,
  display_name
}: ProfileUpdatePropsI): Promise<PostgrestSingleResponse<null>> => {
  const client = await supabase();
  // update, not upsert: the row is created by handle_new_user, and RLS has no
  // INSERT policy on profiles, so an upsert is rejected.
  const res = await client.from('profiles').update({ display_name }).eq('id', id);

  return res;
};

export const SupabaseCompleteOnboarding = async (
  id: string
): Promise<PostgrestSingleResponse<null>> => {
  const client = await supabase();
  const res = await client.from('profiles').update({ onboarding_completed: true }).eq('id', id);

  return res;
};

export const SupabaseUpdateOnboardingPlatform = async (
  userId: string,
  platformType: string
): Promise<PostgrestSingleResponse<null>> => {
  const client = await supabase();
  const res = await client
    .from('profiles')
    .update({ onboarding_platform: platformType })
    .eq('id', userId);

  return res;
};
