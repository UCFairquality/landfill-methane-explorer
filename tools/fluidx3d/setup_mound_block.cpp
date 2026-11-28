#ifndef BENCHMARK
// ===================================================================================================================================================
// Idealized landfill-mound demo: neutral boundary-layer flow over a smooth mound on flat ground, one wind direction (+x), one speed.
// Approach follows the earlier 30 m terrain runs (TRT, FP32, physical nu, Smagorinsky SUBGRID, slip-velocity ground wall with a plane-mean
// controller), changed for a 2 m grid: single (not mirrored) channel with a lid moving at the log-law speed, periodic in x and y, the mound itself
// is a no-slip stair-step solid, and the volume force follows a bulk-velocity controller so the mean flow does not decay over the run.
// Case file (key = value): mound_hdr, mound_bin, out_dir, u10, z0, dt_s, spinup_s, avg_s, sample_dt_s, seed, frame_dt_s, n_frames.
// Frames: the last n_frames * frame_dt_s seconds, instantaneous u v w as float16 (interleaved, x fastest, lowest 100 layers) in out_dir/frames/.
// Output (out_dir): mean_u/v/w.bin and var_u/v/w.bin (float32 LE, SI, nx*ny*nz_fluid, x fastest, fluid layers z centre (k+0.5) dx), slice_xz.bin,
// run_series.csv, run_summary.txt, DONE or FAILED.
// required extensions in defines.hpp: D3Q19, TRT, FP32, VOLUME_FORCE, MOVING_BOUNDARIES, SUBGRID
// ===================================================================================================================================================
#include "info.hpp"
#include <fstream>
#include <map>
#include <random>
#include <chrono>
#include <cstdio>
#include <cstring>
#include <cstdint>
#include <sstream>
#include <filesystem>
static void md_fail(const string& s) { println("ERROR: "+s); std::cout.flush(); exit(1); }
static std::map<string, string> md_read_kv(const string& file) {
	std::map<string, string> kv; std::ifstream in(file); if(!in.good()) md_fail("cannot read "+file);
	string line;
	while(std::getline(in, line)) { const size_t p = line.find('='); if(p==string::npos) continue; kv[trim(line.substr(0, p))] = trim(line.substr(p+1)); }
	return kv;
}
static string md_g(const double x) { char b[64]; snprintf(b, sizeof(b), "%.7g", x); return string(b); }
static bool md_bad(const double x) { uint64_t b; std::memcpy(&b, &x, 8u); return ((b>>52)&0x7FFull)==0x7FFull; } // NaN or Inf, bitwise (the build uses /fp:fast)
static uint16_t md_f2h(const float f) { // IEEE 754 binary16, round to nearest even
	uint32_t x; std::memcpy(&x, &f, 4u);
	const uint32_t sign = (x>>16)&0x8000u; const int32_t e = (int32_t)((x>>23)&0xFFu); uint32_t m = x&0x7FFFFFu;
	if(e==0xFF) return (uint16_t)(sign|0x7C00u|(m ? 0x200u : 0u));
	const int32_t he = e-127+15;
	if(he>=31) return (uint16_t)(sign|0x7C00u);
	if(he<=0) {
		if(he<-10) return (uint16_t)sign;
		m |= 0x800000u; const uint32_t sh = (uint32_t)(14-he); uint32_t hm = m>>sh; const uint32_t rem = m&((1u<<sh)-1u), half = 1u<<(sh-1u);
		if(rem>half||(rem==half&&(hm&1u))) hm++;
		return (uint16_t)(sign|hm);
	}
	uint16_t h = (uint16_t)(sign|((uint32_t)he<<10)|(m>>13)); const uint32_t rem = m&0x1FFFu;
	if(rem>0x1000u||(rem==0x1000u&&(h&1u))) h++;
	return h;
}
static void md_write(const string& file, const void* data, const size_t n) { std::ofstream f(file, std::ios::binary); if(!f.good()) md_fail("cannot write "+file); f.write((const char*)data, (std::streamsize)n); }

void main_setup() {
	if(main_arguments.size()<1u) md_fail("usage: FluidX3D_mound.exe <case.txt>");
	const string case_file = main_arguments[0]; main_arguments.clear();
	std::map<string, string> kv = md_read_kv(case_file);
	auto need = [&](const string& k) { if(!kv.count(k)||kv[k].empty()) md_fail("case file lacks "+k); return kv[k]; };
	string out = need("out_dir"); if(out.back()!='/'&&out.back()!='\\') out += "/";
	std::filesystem::create_directories(out);
	const double u10 = std::stod(need("u10")), z0 = std::stod(need("z0")), si_dt = std::stod(need("dt_s"));
	const double t_spin = std::stod(need("spinup_s")), t_avg = std::stod(need("avg_s")), dt_s = std::stod(need("sample_dt_s"));
	const uint seed = (uint)std::stoul(need("seed"));
	const double frame_dt = kv.count("frame_dt_s") ? std::stod(kv["frame_dt_s"]) : 0.0; const uint n_frames = kv.count("n_frames") ? (uint)std::stoul(kv["n_frames"]) : 0u;
	std::map<string, string> th = md_read_kv(need("mound_hdr"));
	const uint Nx = (uint)std::stoul(th["Nx"]), Ny = (uint)std::stoul(th["Ny"]), Nzf = (uint)std::stoul(th["Nz_fluid"]), Nz = Nzf+2u;
	const double si_dx = std::stod(th["dx_m"]), Lz = (double)Nzf*si_dx;
	const ulong n_solid_expected = std::stoull(th["n_solid_mound"]);
	vector<float> h((size_t)Nx*Ny);
	{ std::ifstream fb(need("mound_bin"), std::ios::binary); if(!fb.good()) md_fail("cannot read mound_bin"); fb.read((char*)h.data(), (std::streamsize)(h.size()*4u)); if((size_t)fb.gcount()!=h.size()*4u) md_fail("mound file too short"); }
	if(sizeof(fpxx)!=4u) md_fail("needs the FP32 build");
	// ------------------------------------------------------------------ parameters ------------------------------------------------------------------
	const double kappa = 0.4, si_nu = 1.5E-5, ustar = kappa*u10/log(10.0/z0);
	const double u_si_per_lbm = si_dx/si_dt; // m/s per lattice velocity unit
	const float lbm_nu = (float)(si_nu*si_dt/(si_dx*si_dx));
	const double z1 = 0.5*si_dx, U_target = ustar/kappa*log(z1/z0), U_lid = ustar/kappa*log(Lz/z0), gain = 0.5, uw0 = 0.7*U_target;
	const double a0 = ustar*ustar/Lz, T_relax = 50.0; // base acceleration [m/s2]; bulk-controller relaxation time [s]
	auto a2lbm = [&](const double a) { return (float)(a*si_dt*si_dt/si_dx); };
	const double dt_b = 1.0; // base chunk [s]; sampling, controller and frame intervals are whole multiples of it
	const ulong n_chunk = (ulong)llround(dt_b/si_dt); if(fabs((double)n_chunk*si_dt-dt_b)>1E-6) md_fail("1 s must be a whole number of steps");
	const uint n_spin = (uint)llround(t_spin/dt_b), n_avgc = (uint)llround(t_avg/dt_b), n_chunks = n_spin+n_avgc, ctrl_every = 10u, sample_every = (uint)llround(dt_s/dt_b), frame_every = n_frames>0u ? (uint)llround(frame_dt/dt_b) : 1u;
	if(n_frames*frame_every>n_avgc) md_fail("frames do not fit in the averaging window");
	const uint i_frame0 = n_chunks-n_frames*frame_every; const uint Nzw = min(Nzf, 100u);
	const ulong steps_total = (ulong)n_chunks*n_chunk;
	println("MOUND params: N = "+to_string(Nx)+" x "+to_string(Ny)+" x "+to_string(Nz)+" ("+to_string((ulong)Nx*Ny*Nz)+" cells), dx = "+md_g(si_dx)+" m, dt = "+md_g(si_dt)+" s ("+md_g(u_si_per_lbm)+" m/s per lattice unit), Lz = "+md_g(Lz)+" m");
	println("MOUND wind: U10 = "+md_g(u10)+" m/s, z0 = "+md_g(z0)+" m -> ustar = "+md_g(ustar)+" m/s; U_target(z1 = "+md_g(z1)+" m) = "+md_g(U_target)+" m/s; lid speed U("+md_g(Lz)+" m) = "+md_g(U_lid)+" m/s; lbm_nu = "+md_g(lbm_nu)+"; base force a0 = ustar^2/Lz = "+md_g(a0)+" m/s2, bulk relaxation "+md_g(T_relax)+" s");
	println("MOUND time: spin-up "+md_g(t_spin)+" s + averaging "+md_g(t_avg)+" s = "+to_string(steps_total)+" steps; sample every "+md_g(dt_s)+" s ("+to_string(n_chunk)+" steps); seed "+to_string(seed));
	string summary; double wall_total = 0.0; bool failed = false;
	{
	LBM lbm(Nx, Ny, Nz, lbm_nu, a2lbm(a0), 0.0f, 0.0f);
	const uint mem_MB = lbm.lbm_domain[0]->get_device().info.memory_used;
	auto zc_of = [&](const uint z) { return ((double)z-0.5)*si_dx; };
	auto ulog = [&](const double zrel) { return ustar/kappa*log(fmax(fmin(zrel, Lz), z1)/z0); };
	vector<ulong> ground; vector<size_t> flatcol; ulong n_solid = 0ull;
	for(uint y=0u; y<Ny; y++) for(uint x=0u; x<Nx; x++) {
		const size_t c = (size_t)x+(size_t)y*Nx; const double hc = (double)h[c];
		if(hc<=0.0) flatcol.push_back(c);
		for(uint z=0u; z<Nz; z++) {
			const ulong n = lbm.index(x, y, z); const double zc = zc_of(z);
			if(z==0u) { lbm.flags[n] = TYPE_S; if(hc<=0.0) ground.push_back(n); } // ground wall layer: slip velocity on flat ground, zero under the mound
			else if(z==Nz-1u) { lbm.flags[n] = TYPE_S; lbm.u.x[n] = (float)(U_lid/u_si_per_lbm); } // lid moving at the log-law speed
			else if(zc<hc) { lbm.flags[n] = TYPE_S; n_solid++; } // mound: no-slip stair-step
			else { lbm.u.x[n] = (float)(ulog(zc-hc)/u_si_per_lbm); }
		}
	}
	if(n_solid!=n_solid_expected) md_fail("mound solid cells "+to_string(n_solid)+" != expected "+to_string(n_solid_expected));
	double uw = uw0;
	auto set_wall = [&]() { const float v = (float)(uw/u_si_per_lbm); parallel_for((ulong)ground.size(), [&](ulong i) { lbm.u.x[ground[i]] = v; }); };
	set_wall();
	std::mt19937 rng(seed);
	for(uint z=1u; z<=Nzf; z++) for(uint y=0u; y<Ny; y++) for(uint x=0u; x<Nx; x++) {
		const ulong n = lbm.index(x, y, z); if(lbm.flags[n]&TYPE_S) continue;
		const double zrel = zc_of(z)-(double)h[(size_t)x+(size_t)y*Nx]; if(!(zrel<120.0)) continue;
		const double amp = 0.2*ulog(zrel)/u_si_per_lbm;
		lbm.u.x[n] += (float)(amp*(2.0*(rng()/4294967296.0)-1.0)); lbm.u.y[n] += (float)(amp*(2.0*(rng()/4294967296.0)-1.0)); lbm.u.z[n] += (float)(amp*(2.0*(rng()/4294967296.0)-1.0));
	}
	println("MOUND geometry: mound solid cells = "+to_string(n_solid)+", flat columns = "+to_string(flatcol.size())+" of "+to_string((ulong)Nx*Ny)+"; device memory "+to_string(mem_MB)+" MB; tau = "+md_g(lbm.get_tau()));
	// ------------------------------------------------------------------ sampling ------------------------------------------------------------------
	const size_t Nf = (size_t)Nx*Ny*Nzf;
	vector<float> SU(Nf, 0.0f), SV(Nf, 0.0f), SW(Nf, 0.0f), SUU(Nf, 0.0f), SVV(Nf, 0.0f), SWW(Nf, 0.0f); uint n_mean = 0u;
	double ub = 0.0, u1 = 0.0, umax = 0.0, mass = 0.0;
	auto stats = [&](const bool do_mass) { // bulk mean u, first-layer mean over flat columns, max |u| (host u must be fresh)
		vector<double> s(Nz, 0.0), nf(Nz, 0.0), um(Nz, 0.0), ms(Nz, 0.0);
		parallel_for(Nz, [&](uint z) { if(z>=1u&&z<=Nzf) for(uint y=0u; y<Ny; y++) for(uint x=0u; x<Nx; x++) {
			const ulong n = lbm.index(x, y, z); if(lbm.flags[n]&TYPE_S) continue;
			const double ux = lbm.u.x[n], uy = lbm.u.y[n], uz = lbm.u.z[n];
			s[z] += ux; nf[z] += 1.0; um[z] = fmax(um[z], sqrt(ux*ux+uy*uy+uz*uz)); if(do_mass) ms[z] += (double)lbm.rho[n];
			if(md_bad(ux)) um[z] = 1E9;
		} });
		double S = 0.0, N = 0.0; umax = 0.0; mass = 0.0; for(uint z=1u; z<=Nzf; z++) { S += s[z]; N += nf[z]; umax = fmax(umax, um[z]); mass += ms[z]; }
		ub = S/N*u_si_per_lbm;
		double a = 0.0; for(const size_t c : flatcol) a += lbm.u.x[lbm.index((uint)(c%Nx), (uint)(c/Nx), 1u)];
		u1 = a/(double)flatcol.size()*u_si_per_lbm;
	};
	auto accumulate = [&]() {
		parallel_for(Nzf, [&](uint zz) { for(uint y=0u; y<Ny; y++) for(uint x=0u; x<Nx; x++) {
			const ulong n = lbm.index(x, y, zz+1u); const size_t m = (size_t)x+(size_t)y*Nx+(size_t)zz*Nx*Ny;
			const float ux = (float)(lbm.u.x[n]*u_si_per_lbm), uy = (float)(lbm.u.y[n]*u_si_per_lbm), uz = (float)(lbm.u.z[n]*u_si_per_lbm);
			SU[m] += ux; SV[m] += uy; SW[m] += uz; SUU[m] += ux*ux; SVV[m] += uy*uy; SWW[m] += uz*uz;
		} });
		n_mean++;
	};
	vector<uint16_t> fbuf(n_frames>0u ? (size_t)3u*Nx*Ny*Nzw : 0u); uint frames_written = 0u;
	if(n_frames>0u) std::filesystem::create_directories(out+"frames");
	auto write_frame = [&]() {
		parallel_for(Nzw, [&](uint zz) { for(uint y=0u; y<Ny; y++) for(uint x=0u; x<Nx; x++) { const ulong n = lbm.index(x, y, zz+1u); const size_t m = 3u*((size_t)x+(size_t)y*Nx+(size_t)zz*Nx*Ny); fbuf[m] = md_f2h((float)(lbm.u.x[n]*u_si_per_lbm)); fbuf[m+1u] = md_f2h((float)(lbm.u.y[n]*u_si_per_lbm)); fbuf[m+2u] = md_f2h((float)(lbm.u.z[n]*u_si_per_lbm)); } });
		char nm[32]; snprintf(nm, sizeof(nm), "frames/f%03u.bin", frames_written); md_write(out+nm, fbuf.data(), fbuf.size()*2u); frames_written++;
	};
	std::ofstream fs(out+"run_series.csv"); fs << "t_s,bulk_u_ms,u1_flat_ms,uw_ms,accel_ms2,max_speed_lbm,mass_rel,wall_s\n";
	lbm.run(0u);
	lbm.u.read_from_device(); lbm.rho.read_from_device(); stats(true);
	const double ub_target = ub, mass0 = mass; double acc = a0, mass_rel = 0.0, umax_run = umax;
	println("MOUND t = 0: bulk u = "+md_g(ub)+" m/s (held as target), <u1> flat = "+md_g(u1)+" m/s, max |u| lbm = "+md_g(umax));
	fs << "0," << md_g(ub) << "," << md_g(u1) << "," << md_g(uw) << "," << md_g(acc) << "," << md_g(umax) << ",0,0\n";
	const auto c_run = std::chrono::steady_clock::now();
	auto wall = [&]() { return std::chrono::duration<double>(std::chrono::steady_clock::now()-c_run).count(); };
	for(uint i=1u; i<=n_chunks; i++) {
		lbm.run(n_chunk, steps_total);
		const double ts = dt_b*(double)i; const bool in_avg = i>n_spin&&((i-n_spin)%sample_every==0u), ctrl = (i%ctrl_every==0u), frame = n_frames>0u&&i>i_frame0&&((i-i_frame0)%frame_every==0u);
		if(in_avg||ctrl||frame) lbm.u.read_from_device();
		if(in_avg) accumulate();
		if(frame) write_frame();
		if(ctrl) {
			const bool do_mass = (i%(6u*ctrl_every)==0u); if(do_mass) lbm.rho.read_from_device();
			stats(do_mass); umax_run = fmax(umax_run, umax); if(do_mass) mass_rel = mass/mass0-1.0;
			if(md_bad(ub)||umax>0.45) { println("MOUND FAILED at t = "+md_g(ts)+" s: bulk u = "+md_g(ub)+", max |u| lbm = "+md_g(umax)); failed = true; break; }
			uw = fmin(fmax(uw+gain*(U_target-u1), 0.0), U_target); set_wall(); lbm.u.write_to_device(); // host u is fresh from the device: only the ground cells change
			acc = fmin(fmax(a0+(ub_target-ub)/T_relax, 0.0), 50.0*a0); lbm.set_fx(a2lbm(acc));
			fs << md_g(ts) << "," << md_g(ub) << "," << md_g(u1) << "," << md_g(uw) << "," << md_g(acc) << "," << md_g(umax) << "," << md_g(mass_rel) << "," << md_g(wall()) << "\n"; fs.flush();
			if(do_mass) println("MOUND t = "+md_g(ts)+" s: bulk u = "+md_g(ub)+" m/s, <u1> = "+md_g(u1)+", u_w = "+md_g(uw)+", accel = "+md_g(acc)+", max |u| lbm = "+md_g(umax)+", mass/m0-1 = "+md_g(mass_rel)+", wall "+md_g(wall())+" s");
		}
	}
	fs.close(); wall_total = wall();
	if(!failed) {
		vector<float> buf(Nf);
		const string nm[6] = {"mean_u.bin", "mean_v.bin", "mean_w.bin", "var_u.bin", "var_v.bin", "var_w.bin"};
		const vector<float>* S1[3] = {&SU, &SV, &SW}; const vector<float>* S2[3] = {&SUU, &SVV, &SWW};
		for(uint c=0u; c<3u; c++) {
			parallel_for((ulong)Nf, [&](ulong m) { buf[m] = (*S1[c])[m]/(float)n_mean; }); md_write(out+nm[c], buf.data(), Nf*4u);
			parallel_for((ulong)Nf, [&](ulong m) { const float mu = (*S1[c])[m]/(float)n_mean; buf[m] = fmax((*S2[c])[m]/(float)n_mean-mu*mu, 0.0f); }); md_write(out+nm[3u+c], buf.data(), Nf*4u);
		}
		const uint yc = Ny/2u; vector<float> sl((size_t)3u*Nx*Nzf); // instantaneous u, v, w on the centre x-z plane at the end of the run
		for(uint zz=0u; zz<Nzf; zz++) for(uint x=0u; x<Nx; x++) { const ulong n = lbm.index(x, yc, zz+1u); const size_t m = 3u*((size_t)x+(size_t)zz*Nx); sl[m] = (float)(lbm.u.x[n]*u_si_per_lbm); sl[m+1u] = (float)(lbm.u.y[n]*u_si_per_lbm); sl[m+2u] = (float)(lbm.u.z[n]*u_si_per_lbm); }
		md_write(out+"slice_xz.bin", sl.data(), sl.size()*4u);
	}
	std::ostringstream f;
	f << "status = " << (failed ? "FAILED" : "DONE") << "\nnx = " << Nx << "\nny = " << Ny << "\nnz_fluid = " << Nzf << "\ndx_m = " << md_g(si_dx) << "\ndt_s = " << md_g(si_dt) << "\nu10_ms = " << md_g(u10) << "\nz0_m = " << md_g(z0) << "\nustar_ms = " << md_g(ustar)
	  << "\nU_target_z1_ms = " << md_g(U_target) << "\nU_lid_ms = " << md_g(U_lid) << "\nbulk_target_ms = " << md_g(ub_target) << "\nspinup_s = " << md_g(t_spin) << "\navg_s = " << md_g(t_avg) << "\nn_frames = " << frames_written << "\nframe_dt_s = " << md_g(frame_dt) << "\nframe_layers = " << Nzw << "\nn_mean_samples = " << n_mean << "\nsteps_total = " << steps_total
	  << "\nwall_s = " << md_g(wall_total) << "\nmlups = " << md_g((double)lbm.get_N()*(double)steps_total/wall_total/1E6) << "\ngpu_memory_MB = " << mem_MB << "\nmax_speed_lbm = " << md_g(umax_run) << "\nmax_speed_ms = " << md_g(umax_run*u_si_per_lbm) << "\nmass_drift_last = " << md_g(mass_rel) << "\nuw_final_ms = " << md_g(uw) << "\naccel_final_ms2 = " << md_g(acc)
	  << "\nseed = " << seed << "\nfluidx3d_commit = dbf0bb5b19233668672f73a0865a41424651a09c\nkernel_change = none\n";
	summary = f.str();
	}
	{ std::ofstream f(out+"run_summary.txt"); f << summary; }
	{ std::ofstream f(out+(failed ? "FAILED" : "DONE")); f << "wall_s = " << md_g(wall_total) << "\n"; }
	println(string("MOUND finished: ")+(failed ? "FAILED" : "DONE")+", wall "+md_g(wall_total)+" s");
}
#endif // !BENCHMARK
